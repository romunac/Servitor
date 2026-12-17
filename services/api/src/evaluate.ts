import type pg from 'pg';

type Db = Pick<pg.Pool, 'connect' | 'query'>;

export const STALE_AFTER_MS = 5 * 60 * 1000;
export const OFFLINE_AFTER_MS = 30 * 60 * 1000;
export const SENSOR_WINDOW_MS = 24 * 60 * 60 * 1000;
/**
 * Accepted clock skew between an agent and the API. Samples timestamped
 * further in the future than this are rejected at ingest and ignored by
 * evaluation, so a forged future timestamp cannot pin the "latest" value.
 */
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
/** Oldest sample accepted at ingest (covers the agent's offline spool). */
export const MAX_SAMPLE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type HealthState = 'healthy' | 'stale' | 'offline' | 'sensor_missing';

export interface Policy {
  id: string;
  tenantId: string;
  name: string;
  metric: string;
  warningThreshold: number;
  criticalThreshold: number;
  sustainedSeconds: number;
  hysteresis: number;
  enabled: boolean;
  version: number;
}

interface Sample {
  value: number;
  observedAt: Date;
}

export function setTenant(client: pg.PoolClient, tenantId: string): Promise<unknown> {
  return client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
}

export async function audit(
  client: pg.PoolClient,
  event: { tenantId: string; actorId?: string | null; action: string; subjectType: string; subjectId: string; details?: Record<string, unknown> }
): Promise<void> {
  await client.query(
    `INSERT INTO audit_events (tenant_id, actor_id, action, subject_type, subject_id, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [event.tenantId, event.actorId ?? null, event.action, event.subjectType, event.subjectId, JSON.stringify(event.details ?? {})]
  );
}

export async function incidentEvent(
  client: pg.PoolClient,
  row: { tenantId: string; incidentId: string; actorId?: string | null; eventType: string; fromValue?: string | null; toValue?: string | null }
): Promise<void> {
  await client.query(
    `INSERT INTO incident_events (incident_id, tenant_id, actor_id, event_type, from_value, to_value)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [row.incidentId, row.tenantId, row.actorId ?? null, row.eventType, row.fromValue ?? null, row.toValue ?? null]
  );
}

/** Health state for one host, from last-seen and latest-sample times. */
export function healthState(
  lastSeenAt: Date | null,
  latestSampleAt: Date | null,
  hasTemperatureSensor: boolean,
  now = new Date()
): HealthState {
  if (!lastSeenAt || now.getTime() - lastSeenAt.getTime() >= OFFLINE_AFTER_MS) return 'offline';
  if (!hasTemperatureSensor) return 'sensor_missing';
  if (!latestSampleAt || now.getTime() - latestSampleAt.getTime() >= STALE_AFTER_MS) return 'stale';
  return 'healthy';
}

type Severity = 'warning' | 'critical';

function breachLevel(value: number, policy: Policy): Severity | null {
  if (value >= policy.criticalThreshold) return 'critical';
  if (value >= policy.warningThreshold) return 'warning';
  return null;
}

/**
 * One reading per batch for a host and metric: the highest value among the
 * batch's samples. A host with several temperature sensors sends one sample
 * per sensor in each batch, so this judges it by its hottest sensor rather
 * than by whichever sensor's row happens to sort first.
 */
const BATCH_READINGS = `SELECT max(value) AS value, max(observed_at) AS "observedAt"
  FROM metric_samples
  WHERE tenant_id = $1 AND host_id = $2 AND name = $3 AND observed_at <= $4 AND observed_at >= $5
  GROUP BY batch_id`;

async function latestReading(
  client: pg.PoolClient,
  tenantId: string,
  hostId: string,
  metric: string,
  latestAcceptable: Date,
  oldestAcceptable: Date
): Promise<Sample | undefined> {
  const latest = await client.query(`${BATCH_READINGS} ORDER BY max(observed_at) DESC LIMIT 1`, [
    tenantId,
    hostId,
    metric,
    latestAcceptable,
    oldestAcceptable
  ]);
  const row = latest.rows[0] as { value: unknown; observedAt: unknown } | undefined;
  if (!row) return undefined;
  const sample = { value: Number(row.value), observedAt: new Date(row.observedAt as string | Date) };
  return Number.isFinite(sample.value) && !Number.isNaN(sample.observedAt.getTime()) ? sample : undefined;
}

/**
 * True when the breach held for the whole sustained window: every reading in
 * [now - sustained, now] breaches at `level`, and the host has a reading from
 * before the window start, so the window is fully covered. With sustained 0
 * the latest reading (which already breaches at `level`) is enough.
 *
 * The check runs over the whole window in SQL. breachLevel rises with the
 * value, so every reading breaches at `level` exactly when the lowest and the
 * highest reading do; no row limit can cut the window short.
 */
async function sustainedBreach(
  client: pg.PoolClient,
  tenantId: string,
  hostId: string,
  policy: Policy,
  level: Severity,
  now: Date,
  latestAcceptable: Date,
  oldestAcceptable: Date
): Promise<boolean> {
  if (policy.sustainedSeconds === 0) return true;
  const windowStart = new Date(now.getTime() - policy.sustainedSeconds * 1000);
  if (windowStart < oldestAcceptable) return false;
  const window = await client.query(
    `SELECT min(value) AS lo, max(value) AS hi, count(*)::int AS n FROM (${BATCH_READINGS}) readings`,
    [tenantId, hostId, policy.metric, latestAcceptable, windowStart]
  );
  const { lo, hi, n } = window.rows[0] as { lo: unknown; hi: unknown; n: number };
  if (n === 0) return false;
  const [low, high] = [Number(lo), Number(hi)];
  if (!Number.isFinite(low) || !Number.isFinite(high)) return false;
  if (breachLevel(low, policy) !== level || breachLevel(high, policy) !== level) return false;
  const before = await client.query(
    `SELECT 1 FROM metric_samples
     WHERE tenant_id = $1 AND host_id = $2 AND name = $3 AND observed_at < $4 AND observed_at >= $5
     LIMIT 1`,
    [tenantId, hostId, policy.metric, windowStart, oldestAcceptable]
  );
  return (before.rowCount ?? 0) > 0;
}

/** Recovery: value below the warning threshold minus hysteresis — fully clear. */
function recovered(value: number, policy: Policy): boolean {
  return value < policy.warningThreshold - policy.hysteresis;
}

export async function recordNotificationIntent(
  client: pg.PoolClient,
  tenantId: string,
  incidentId: string,
  severity: Severity
): Promise<void> {
  // One intent per incident per severity per channel; deduped by the
  // unique (incident_id, channel, dedup_key). The intent is durable and
  // starts 'pending'; delivery attempts are recorded by the dispatcher
  // (notify.ts) once a transport for the channel is configured.
  for (const channel of ['email', 'webpush']) {
    const dedupKey = `${incidentId}:${severity}`;
    await client.query(
      `INSERT INTO notification_intents (tenant_id, incident_id, channel, dedup_key)
       VALUES ($1, $2, $3, $4) ON CONFLICT (incident_id, channel, dedup_key) DO NOTHING`,
      [tenantId, incidentId, channel, dedupKey]
    );
  }
}

export interface EvaluationResult {
  policiesEvaluated: number;
  hostsEvaluated: number;
  incidentsOpened: number;
  incidentsEscalated: number;
  incidentsRecovered: number;
}

/**
 * Evaluate every enabled alert policy for a tenant against durable telemetry.
 * Opens, escalates, and recovers incidents; dedup is enforced by the
 * partial unique index on open incidents. Safe to run concurrently: the
 * upsert is guarded by the index and the transaction.
 */
export async function evaluateTenant(db: Db, tenantId: string, now = new Date()): Promise<EvaluationResult> {
  const result: EvaluationResult = {
    policiesEvaluated: 0,
    hostsEvaluated: 0,
    incidentsOpened: 0,
    incidentsEscalated: 0,
    incidentsRecovered: 0
  };
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await setTenant(client, tenantId);
    const policies = await client.query(
      `SELECT id, tenant_id AS "tenantId", name, metric,
              warning_threshold AS "warningThreshold", critical_threshold AS "criticalThreshold",
              sustained_seconds AS "sustainedSeconds", hysteresis, enabled, version
       FROM alert_policies WHERE tenant_id = $1 AND enabled = true ORDER BY created_at`,
      [tenantId]
    );
    // A fixed order: incident rows are locked per host below, and two
    // evaluations of one tenant must take those locks in the same order.
    const hosts = await client.query('SELECT id FROM hosts WHERE tenant_id = $1 ORDER BY id', [tenantId]);
    const latestAcceptable = new Date(now.getTime() + MAX_FUTURE_SKEW_MS);
    const oldestAcceptable = new Date(now.getTime() - MAX_SAMPLE_AGE_MS);
    result.policiesEvaluated = policies.rowCount ?? 0;
    result.hostsEvaluated = hosts.rowCount ?? 0;

    for (const policyRow of policies.rows as Policy[]) {
      // Numeric columns can come back from pg as strings; coerce and skip
      // a policy whose thresholds are not usable numbers.
      const policy: Policy = {
        ...policyRow,
        warningThreshold: Number(policyRow.warningThreshold),
        criticalThreshold: Number(policyRow.criticalThreshold),
        sustainedSeconds: Number(policyRow.sustainedSeconds),
        hysteresis: Number(policyRow.hysteresis)
      };
      if (
        ![policy.warningThreshold, policy.criticalThreshold, policy.sustainedSeconds, policy.hysteresis].every(
          Number.isFinite
        ) ||
        policy.sustainedSeconds < 0
      ) {
        continue;
      }
      for (const host of hosts.rows as { id: string }[]) {
        const hostId = host.id;
        // Only samples inside the accepted time window count: rows dated in
        // the future (beyond clock skew) would otherwise stay "latest"
        // forever and hold an incident open or suppress recovery.
        const latest = await latestReading(client, tenantId, hostId, policy.metric, latestAcceptable, oldestAcceptable);
        const ruleKey = `policy:${policy.id}:${policy.metric}`;

        const open = await client.query(
          `SELECT id, severity, status FROM incidents
           WHERE tenant_id = $1 AND host_id = $2 AND rule_key = $3 AND status IN ('open', 'in_progress')
           FOR UPDATE`,
          [tenantId, hostId, ruleKey]
        );

        if (!latest) {
          continue; // No samples: nothing to evaluate; health states cover it.
        }
        const level = breachLevel(latest.value, policy);

        if (
          level &&
          (await sustainedBreach(client, tenantId, hostId, policy, level, now, latestAcceptable, oldestAcceptable))
        ) {
          if (open.rowCount === 0) {
            const created = await client.query(
              `INSERT INTO incidents (tenant_id, host_id, rule_key, severity, status, policy_id, policy_version, metric, current_value)
               VALUES ($1, $2, $3, $4, 'open', $5, $6, $7, $8)
               ON CONFLICT (tenant_id, host_id, rule_key) WHERE status IN ('open', 'in_progress') DO NOTHING
               RETURNING id`,
              [tenantId, hostId, ruleKey, level, policy.id, policy.version, policy.metric, latest.value]
            );
            if (created.rowCount) {
              const incidentId = created.rows[0].id as string;
              await incidentEvent(client, { tenantId, incidentId, eventType: 'opened', toValue: level });
              await audit(client, {
                tenantId,
                action: 'incident_opened',
                subjectType: 'incident',
                subjectId: incidentId,
                details: { hostId, ruleKey, severity: level, policyId: policy.id, policyVersion: policy.version }
              });
              await recordNotificationIntent(client, tenantId, incidentId, level);
              result.incidentsOpened += 1;
            }
          } else {
            const incident = open.rows[0];
            const currentSeverity = incident.severity as Severity;
            if (level === 'critical' && currentSeverity === 'warning') {
              await client.query(
                `UPDATE incidents SET severity = 'critical', current_value = $2 WHERE id = $1`,
                [incident.id, latest.value]
              );
              await incidentEvent(client, { tenantId, incidentId: incident.id as string, eventType: 'severity_changed', fromValue: 'warning', toValue: 'critical' });
              await audit(client, {
                tenantId,
                action: 'incident_severity_changed',
                subjectType: 'incident',
                subjectId: incident.id as string,
                details: { hostId, ruleKey, from: 'warning', to: 'critical' }
              });
              await recordNotificationIntent(client, tenantId, incident.id as string, 'critical');
              result.incidentsEscalated += 1;
            } else if (level === 'warning' && currentSeverity === 'critical') {
              // De-escalate: still breaching warning, no longer critical.
              await client.query(
                `UPDATE incidents SET severity = 'warning', current_value = $2 WHERE id = $1`,
                [incident.id, latest.value]
              );
              await incidentEvent(client, { tenantId, incidentId: incident.id as string, eventType: 'severity_changed', fromValue: 'critical', toValue: 'warning' });
              await audit(client, {
                tenantId,
                action: 'incident_severity_changed',
                subjectType: 'incident',
                subjectId: incident.id as string,
                details: { hostId, ruleKey, from: 'critical', to: 'warning' }
              });
            } else {
              await client.query(`UPDATE incidents SET current_value = $2 WHERE id = $1`, [
                incident.id,
                latest.value
              ]);
            }
          }
        } else if (open.rowCount) {
          // No sustained breach: recover only when fully clear, past the
          // hysteresis band. A value inside the band leaves it open.
          const incident = open.rows[0];
          const severity = incident.severity as Severity;
          if (recovered(latest.value, policy)) {
            await client.query(
              `UPDATE incidents SET status = 'resolved', resolved_at = now() WHERE id = $1`,
              [incident.id]
            );
            await incidentEvent(client, { tenantId, incidentId: incident.id as string, eventType: 'recovered', fromValue: severity, toValue: 'resolved' });
            await audit(client, {
              tenantId,
              action: 'incident_recovered',
              subjectType: 'incident',
              subjectId: incident.id as string,
              details: { hostId, ruleKey, severity }
            });
            result.incidentsRecovered += 1;
          }
        }
      }
    }
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
