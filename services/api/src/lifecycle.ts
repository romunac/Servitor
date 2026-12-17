import type pg from 'pg';

type Db = Pick<pg.Pool, 'connect' | 'query'>;

/**
 * Tenant data lifecycle jobs: retention (age-based deletion) and tenant
 * deletion (purge of everything a tenant owns).
 *
 * Isolation rules, enforced in every statement here:
 *  - every job takes exactly one tenant id;
 *  - each transaction sets app.tenant_id (row-level security, defence in
 *    depth) AND every read/delete filters on tenant_id = $1 (or joins to a
 *    tenant-owned row through tenant_id), so a job cannot select or delete
 *    another tenant's rows even with RLS bypassed;
 *  - deletes run in small batches, each in its own transaction, so a job
 *    that fails part-way can simply be re-run: it continues where it left
 *    off and never deletes anything twice.
 */

export interface RetentionDefaults {
  telemetryDays: number;
  incidentDays: number;
  auditDays: number;
}

export interface RetentionPolicy extends RetentionDefaults {
  source: { telemetryDays: 'tenant' | 'default'; incidentDays: 'tenant' | 'default'; auditDays: 'tenant' | 'default' };
}

export type LifecycleCounts = Record<string, number>;

export interface LifecycleRunResult {
  tenantId: string;
  job: 'retention' | 'tenant_deletion';
  dryRun: boolean;
  counts: LifecycleCounts;
  cutoffs?: Record<string, string>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BATCH = 5000;

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

/**
 * Deployment defaults. These are configuration placeholders: the actual
 * periods are a product/legal decision (see docs/data-lifecycle.md) and
 * must be confirmed before they are presented to customers.
 */
export function retentionDefaultsFromEnv(env: NodeJS.ProcessEnv = process.env): RetentionDefaults {
  return {
    telemetryDays: positiveInt(env.RETENTION_TELEMETRY_DAYS, 90),
    incidentDays: positiveInt(env.RETENTION_INCIDENT_DAYS, 365),
    auditDays: positiveInt(env.RETENTION_AUDIT_DAYS, 365)
  };
}

async function scoped<T>(db: Db, tenantId: string, fn: (client: pg.PoolClient) => Promise<T>, purge = false): Promise<T> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    if (purge) await client.query(`SELECT set_config('servitor.lifecycle_purge', 'on', true)`);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function effectiveRetention(db: Db, tenantId: string, defaults: RetentionDefaults): Promise<RetentionPolicy> {
  return scoped(db, tenantId, async (client) => {
    const row = (
      await client.query(
        `SELECT telemetry_days AS "telemetryDays", incident_days AS "incidentDays", audit_days AS "auditDays"
         FROM tenant_retention_policies WHERE tenant_id = $1`,
        [tenantId]
      )
    ).rows[0] as Partial<Record<keyof RetentionDefaults, number | null>> | undefined;
    const pick = (k: keyof RetentionDefaults) => (row?.[k] ? (row[k] as number) : defaults[k]);
    const src = (k: keyof RetentionDefaults): 'tenant' | 'default' => (row?.[k] ? 'tenant' : 'default');
    return {
      telemetryDays: pick('telemetryDays'),
      incidentDays: pick('incidentDays'),
      auditDays: pick('auditDays'),
      source: { telemetryDays: src('telemetryDays'), incidentDays: src('incidentDays'), auditDays: src('auditDays') }
    };
  });
}

/** Repeatedly delete up to `batch` rows in their own transaction until none remain. */
async function deleteInBatches(
  db: Db,
  tenantId: string,
  sql: string,
  params: unknown[],
  batch: number,
  purge = false
): Promise<number> {
  let total = 0;
  for (;;) {
    const deleted = await scoped(db, tenantId, (c) => c.query(sql, [...params, batch]), purge);
    const n = deleted.rowCount ?? 0;
    total += n;
    if (n < batch) return total;
  }
}

async function startRun(db: Db, tenantId: string, job: 'retention' | 'tenant_deletion', dryRun: boolean): Promise<number> {
  const r = await scoped(db, tenantId, (c) =>
    c.query(`INSERT INTO lifecycle_job_runs (tenant_id, job, dry_run, status) VALUES ($1, $2, $3, 'running') RETURNING id`, [tenantId, job, dryRun])
  );
  return Number(r.rows[0].id);
}

async function endRun(db: Db, tenantId: string, runId: number, status: 'succeeded' | 'failed', counts: LifecycleCounts, error?: string): Promise<void> {
  await scoped(db, tenantId, (c) =>
    c.query(
      `UPDATE lifecycle_job_runs SET status = $3, finished_at = now(), counts = $4, error = $5 WHERE id = $1 AND tenant_id = $2`,
      [runId, tenantId, status, JSON.stringify(counts), error ? error.slice(0, 500) : null]
    )
  );
}

// Shared predicates. $1 is always the tenant id and $2 the cutoff.
const SAMPLES_EXPIRED = `tenant_id = $1 AND received_at < $2`;
// A batch is removed only after all of its samples are gone. Batches carry
// no tenant_id, so ownership goes through the tenant's hosts.
const BATCHES_EXPIRED = `host_id IN (SELECT id FROM hosts WHERE tenant_id = $1) AND accepted_at < $2
  AND NOT EXISTS (SELECT 1 FROM metric_samples s WHERE s.batch_id = metric_batches.batch_id)`;
// Only resolved incidents expire; open/in-progress incidents are kept.
const INCIDENTS_EXPIRED = `tenant_id = $1 AND status = 'resolved' AND resolved_at < $2`;
const AUDIT_EXPIRED = `tenant_id = $1 AND created_at < $2`;

/**
 * Apply the tenant's retention policy. With dryRun, only counts what would
 * be deleted. Reports: no report data is stored by the current API (PDF
 * reporting is not implemented), so there is nothing to expire for it.
 */
export async function runRetention(
  db: Db,
  tenantId: string,
  defaults: RetentionDefaults,
  options: { dryRun?: boolean; now?: Date; batchSize?: number } = {}
): Promise<LifecycleRunResult> {
  const dryRun = options.dryRun ?? true;
  const now = options.now ?? new Date();
  const batch = options.batchSize ?? DEFAULT_BATCH;
  const policy = await effectiveRetention(db, tenantId, defaults);
  const telemetryCutoff = new Date(now.getTime() - policy.telemetryDays * DAY_MS);
  const incidentCutoff = new Date(now.getTime() - policy.incidentDays * DAY_MS);
  const auditCutoff = new Date(now.getTime() - policy.auditDays * DAY_MS);
  const cutoffs = {
    telemetry: telemetryCutoff.toISOString(),
    incidents: incidentCutoff.toISOString(),
    audit: auditCutoff.toISOString()
  };
  const runId = await startRun(db, tenantId, 'retention', dryRun);
  const counts: LifecycleCounts = {};
  try {
    if (dryRun) {
      await scoped(db, tenantId, async (c) => {
        const count = async (sql: string, cutoff: Date) => Number((await c.query(sql, [tenantId, cutoff])).rows[0].n);
        counts.metric_samples = await count(`SELECT count(*) AS n FROM metric_samples WHERE ${SAMPLES_EXPIRED}`, telemetryCutoff);
        counts.metric_batches = await count(
          `SELECT count(*) AS n FROM metric_batches b WHERE b.host_id IN (SELECT id FROM hosts WHERE tenant_id = $1) AND b.accepted_at < $2
           AND NOT EXISTS (SELECT 1 FROM metric_samples s WHERE s.batch_id = b.batch_id AND NOT (s.tenant_id = $1 AND s.received_at < $2))`,
          telemetryCutoff
        );
        counts.incidents = await count(`SELECT count(*) AS n FROM incidents WHERE ${INCIDENTS_EXPIRED}`, incidentCutoff);
        counts.incident_children = await count(
          `SELECT (SELECT count(*) FROM incident_notes n WHERE n.tenant_id = $1 AND n.incident_id IN (SELECT id FROM incidents WHERE ${INCIDENTS_EXPIRED}))
                + (SELECT count(*) FROM incident_events e WHERE e.tenant_id = $1 AND e.incident_id IN (SELECT id FROM incidents WHERE ${INCIDENTS_EXPIRED}))
                + (SELECT count(*) FROM notification_intents i WHERE i.tenant_id = $1 AND i.incident_id IN (SELECT id FROM incidents WHERE ${INCIDENTS_EXPIRED})) AS n`,
          incidentCutoff
        );
        counts.audit_events = await count(`SELECT count(*) AS n FROM audit_events WHERE ${AUDIT_EXPIRED}`, auditCutoff);
      });
    } else {
      counts.metric_samples = await deleteInBatches(
        db,
        tenantId,
        `DELETE FROM metric_samples WHERE id IN (SELECT id FROM metric_samples WHERE ${SAMPLES_EXPIRED} LIMIT $3)`,
        [tenantId, telemetryCutoff],
        batch
      );
      counts.metric_batches = await deleteInBatches(
        db,
        tenantId,
        `DELETE FROM metric_batches WHERE batch_id IN (SELECT batch_id FROM metric_batches WHERE ${BATCHES_EXPIRED} LIMIT $3)`,
        [tenantId, telemetryCutoff],
        batch
      );
      // Incidents: children first, then the incident, per batch of incidents.
      let incidents = 0;
      let children = 0;
      for (;;) {
        const r = await scoped(db, tenantId, async (c) => {
          const ids = (await c.query(`SELECT id FROM incidents WHERE ${INCIDENTS_EXPIRED} LIMIT $3`, [tenantId, incidentCutoff, batch])).rows.map(
            (row) => row.id as string
          );
          if (ids.length === 0) return { incidents: 0, children: 0 };
          let ch = 0;
          ch += (
            await c.query(
              `DELETE FROM notification_attempts WHERE tenant_id = $1 AND intent_id IN (SELECT id FROM notification_intents WHERE tenant_id = $1 AND incident_id = ANY($2::uuid[]))`,
              [tenantId, ids]
            )
          ).rowCount ?? 0;
          ch += (await c.query(`DELETE FROM notification_intents WHERE tenant_id = $1 AND incident_id = ANY($2::uuid[])`, [tenantId, ids])).rowCount ?? 0;
          ch += (await c.query(`DELETE FROM incident_notes WHERE tenant_id = $1 AND incident_id = ANY($2::uuid[])`, [tenantId, ids])).rowCount ?? 0;
          ch += (await c.query(`DELETE FROM incident_events WHERE tenant_id = $1 AND incident_id = ANY($2::uuid[])`, [tenantId, ids])).rowCount ?? 0;
          const inc = (await c.query(`DELETE FROM incidents WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [tenantId, ids])).rowCount ?? 0;
          return { incidents: inc, children: ch };
        });
        incidents += r.incidents;
        children += r.children;
        if (r.incidents < batch) break;
      }
      counts.incidents = incidents;
      counts.incident_children = children;
      counts.audit_events = await deleteInBatches(
        db,
        tenantId,
        `DELETE FROM audit_events WHERE id IN (SELECT id FROM audit_events WHERE ${AUDIT_EXPIRED} LIMIT $3)`,
        [tenantId, auditCutoff],
        batch,
        true
      );
    }
    await endRun(db, tenantId, runId, 'succeeded', counts);
    return { tenantId, job: 'retention', dryRun, counts, cutoffs };
  } catch (error) {
    await endRun(db, tenantId, runId, 'failed', counts, error instanceof Error ? error.message : String(error)).catch(() => undefined);
    throw error;
  }
}

/**
 * Tenant-owned tables in a foreign-key-safe deletion order. Every statement
 * is filtered by the tenant id ($1). Re-running after a failure is safe.
 */
export const PURGE_STEPS: { name: string; sql: string; purge?: boolean; batched?: boolean }[] = [
  // Agent access goes first, so agents that keep reporting stop adding
  // samples while the purge runs; otherwise a sample that lands after the
  // samples step blocks the batches and hosts steps on a foreign key.
  { name: 'agent_credentials', sql: `DELETE FROM agent_credentials WHERE tenant_id = $1` },
  { name: 'enrollment_tokens', sql: `DELETE FROM enrollment_tokens WHERE tenant_id = $1` },
  { name: 'notification_attempts', sql: `DELETE FROM notification_attempts WHERE tenant_id = $1` },
  { name: 'notification_intents', sql: `DELETE FROM notification_intents WHERE tenant_id = $1` },
  { name: 'incident_notes', sql: `DELETE FROM incident_notes WHERE tenant_id = $1` },
  { name: 'incident_events', sql: `DELETE FROM incident_events WHERE tenant_id = $1` },
  { name: 'incidents', sql: `DELETE FROM incidents WHERE tenant_id = $1` },
  { name: 'alert_policy_versions', sql: `DELETE FROM alert_policy_versions WHERE tenant_id = $1` },
  { name: 'alert_policies', sql: `DELETE FROM alert_policies WHERE tenant_id = $1` },
  {
    name: 'metric_samples',
    sql: `DELETE FROM metric_samples WHERE id IN (SELECT id FROM metric_samples WHERE tenant_id = $1 LIMIT $2)`,
    batched: true
  },
  {
    name: 'metric_batches',
    sql: `DELETE FROM metric_batches WHERE batch_id IN (SELECT batch_id FROM metric_batches WHERE host_id IN (SELECT id FROM hosts WHERE tenant_id = $1) LIMIT $2)`,
    batched: true
  },
  { name: 'webpush_subscriptions', sql: `DELETE FROM webpush_subscriptions WHERE tenant_id = $1` },
  { name: 'hosts', sql: `DELETE FROM hosts WHERE tenant_id = $1` },
  { name: 'tenant_retention_policies', sql: `DELETE FROM tenant_retention_policies WHERE tenant_id = $1` },
  {
    name: 'audit_events',
    sql: `DELETE FROM audit_events WHERE id IN (SELECT id FROM audit_events WHERE tenant_id = $1 LIMIT $2)`,
    purge: true,
    batched: true
  }
];

/**
 * Deletes the given users where they are now orphaned: no membership
 * anywhere and no reference from any remaining row. Users still referenced
 * elsewhere are left alone.
 */
async function deleteOrphanedUsers(c: pg.PoolClient, memberIds: string[]): Promise<number> {
  const orphanFilter = `u.id = ANY($1::uuid[])
    AND NOT EXISTS (SELECT 1 FROM tenant_memberships m WHERE m.user_id = u.id)
    AND NOT EXISTS (SELECT 1 FROM incident_notes n WHERE n.author_id = u.id)
    AND NOT EXISTS (SELECT 1 FROM incident_events e WHERE e.actor_id = u.id)
    AND NOT EXISTS (SELECT 1 FROM alert_policies p WHERE p.created_by = u.id)
    AND NOT EXISTS (SELECT 1 FROM alert_policy_versions v WHERE v.changed_by = u.id)
    AND NOT EXISTS (SELECT 1 FROM incidents i WHERE i.acknowledged_by = u.id OR i.assigned_to = u.id)
    AND NOT EXISTS (SELECT 1 FROM webpush_subscriptions w WHERE w.user_id = u.id)
    AND NOT EXISTS (SELECT 1 FROM tenant_retention_policies r WHERE r.updated_by = u.id)`;
  await c.query(`DELETE FROM refresh_tokens WHERE user_id IN (SELECT u.id FROM users u WHERE ${orphanFilter})`, [memberIds]);
  return (await c.query(`DELETE FROM users u WHERE ${orphanFilter}`, [memberIds])).rowCount ?? 0;
}

/**
 * Purge every row the tenant owns. Users who belonged only to this tenant
 * (and are referenced by no other tenant's rows) are deleted too; users
 * who are members of another tenant are kept and only lose this
 * membership. The tenants row is kept as a tombstone (name cleared,
 * deleted_at set) together with the deletion request and the job-run log,
 * which hold no customer content.
 */
export async function purgeTenant(
  db: Db,
  tenantId: string,
  options: { dryRun?: boolean; batchSize?: number } = {}
): Promise<LifecycleRunResult> {
  const dryRun = options.dryRun ?? true;
  const batch = options.batchSize ?? DEFAULT_BATCH;
  const runId = await startRun(db, tenantId, 'tenant_deletion', dryRun);
  const counts: LifecycleCounts = {};
  try {
    if (dryRun) {
      const memberIds = await scoped(db, tenantId, async (c) =>
        (await c.query(`SELECT user_id FROM tenant_memberships WHERE tenant_id = $1`, [tenantId])).rows.map((r) => r.user_id as string)
      );
      await scoped(db, tenantId, async (c) => {
        for (const step of PURGE_STEPS) {
          const table = step.name;
          const where =
            table === 'metric_batches' ? `host_id IN (SELECT id FROM hosts WHERE tenant_id = $1)` : `tenant_id = $1`;
          counts[table] = Number((await c.query(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, [tenantId])).rows[0].n);
        }
        counts.tenant_memberships = memberIds.length;
      });
    } else {
      for (const step of PURGE_STEPS) {
        counts[step.name] = step.batched
          ? await deleteInBatches(db, tenantId, step.sql, [tenantId], batch, step.purge)
          : ((await scoped(db, tenantId, (c) => c.query(step.sql, [tenantId]), step.purge)).rowCount ?? 0);
      }
      // Memberships and the users they orphan go in one transaction: the
      // memberships are how those users are found, so if the users step
      // failed after the memberships were gone, a re-run could not find them.
      await scoped(db, tenantId, async (c) => {
        const removed = await c.query(`DELETE FROM tenant_memberships WHERE tenant_id = $1 RETURNING user_id`, [tenantId]);
        counts.tenant_memberships = removed.rowCount ?? 0;
        const memberIds = removed.rows.map((r) => r.user_id as string);
        counts.users = memberIds.length === 0 ? 0 : await deleteOrphanedUsers(c, memberIds);
      });
      await scoped(db, tenantId, (c) =>
        c.query(`UPDATE tenants SET name = '[deleted]', deleted_at = COALESCE(deleted_at, now()) WHERE id = $1`, [tenantId])
      );
    }
    await endRun(db, tenantId, runId, 'succeeded', counts);
    return { tenantId, job: 'tenant_deletion', dryRun, counts };
  } catch (error) {
    await endRun(db, tenantId, runId, 'failed', counts, error instanceof Error ? error.message : String(error)).catch(() => undefined);
    throw error;
  }
}

/** Run retention for every active tenant. One tenant's failure does not stop the others. */
export async function runRetentionForAllTenants(
  db: Db,
  defaults: RetentionDefaults,
  options: { dryRun?: boolean; now?: Date; batchSize?: number } = {}
): Promise<{ results: LifecycleRunResult[]; failures: { tenantId: string; error: string }[] }> {
  const tenants = (await db.query(`SELECT id FROM tenants WHERE deleted_at IS NULL ORDER BY id`)).rows as { id: string }[];
  const results: LifecycleRunResult[] = [];
  const failures: { tenantId: string; error: string }[] = [];
  for (const t of tenants) {
    try {
      results.push(await runRetention(db, t.id, defaults, options));
    } catch (error) {
      failures.push({ tenantId: t.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { results, failures };
}

/** Execute deletion requests whose grace period has passed. */
export async function runDueTenantDeletions(
  db: Db,
  options: { dryRun?: boolean; now?: Date; batchSize?: number } = {}
): Promise<{ results: LifecycleRunResult[]; failures: { tenantId: string; error: string }[] }> {
  const now = options.now ?? new Date();
  const due = (
    await db.query(
      `SELECT id, tenant_id AS "tenantId" FROM tenant_deletion_requests WHERE status = 'pending' AND execute_after <= $1 ORDER BY execute_after`,
      [now]
    )
  ).rows as { id: string; tenantId: string }[];
  const results: LifecycleRunResult[] = [];
  const failures: { tenantId: string; error: string }[] = [];
  for (const request of due) {
    try {
      // The list was read before earlier purges ran: skip a request that is
      // no longer pending (cancelled or completed meanwhile).
      const still = await scoped(db, request.tenantId, (c) =>
        c.query(`SELECT 1 FROM tenant_deletion_requests WHERE id = $1 AND status = 'pending'`, [request.id])
      );
      if (!still.rowCount) continue;
      const result = await purgeTenant(db, request.tenantId, options);
      if (!result.dryRun) {
        await scoped(db, request.tenantId, (c) =>
          c.query(
            `UPDATE tenant_deletion_requests SET status = 'completed', completed_at = now() WHERE id = $1 AND tenant_id = $2 AND status = 'pending'`,
            [request.id, request.tenantId]
          )
        );
      }
      results.push(result);
    } catch (error) {
      failures.push({ tenantId: request.tenantId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { results, failures };
}

/** Run `fn` only if this process wins the cluster-wide advisory lock. */
export async function withAdvisoryLock<T>(db: Db, key: number, fn: () => Promise<T>): Promise<T | null> {
  const client = await db.connect();
  try {
    const got = (await client.query('SELECT pg_try_advisory_lock($1) AS ok', [key])).rows[0].ok as boolean;
    if (!got) return null;
    try {
      return await fn();
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [key]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

export const LIFECYCLE_LOCK_KEY = 0x5e7_1fe;
