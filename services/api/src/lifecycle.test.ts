import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { PURGE_STEPS, purgeTenant, runDueTenantDeletions, runRetention, runRetentionForAllTenants, type RetentionDefaults } from './lifecycle.js';
import { createApp } from './server.js';
import { DATABASE_URL, JWT_SECRET, addUser, applyMigrations, makeHost, makeIncidentWithIntents, makeTenant, request, resetDb } from './testkit.js';

// Issue #20: tenant-aware retention and deletion jobs. Every test seeds two
// tenants with the same shape of data and checks that a job for one tenant
// never reads, keeps, or deletes the other tenant's rows.

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 5 });
const DEFAULTS: RetentionDefaults = { telemetryDays: 30, incidentDays: 90, auditDays: 180 };
const DAY = 24 * 60 * 60 * 1000;

before(async () => {
  await applyMigrations(pool);
});

after(async () => {
  await pool.end();
});

beforeEach(async () => {
  await resetDb(pool);
});

/** Old and recent data of every kind for one tenant. */
async function seed(tenantId: string, adminId: string) {
  const hostId = await makeHost(pool, tenantId);
  const ago = (days: number) => new Date(Date.now() - days * DAY);
  for (const [batchAge, sampleAges] of [
    [40, [40, 40]],
    [5, [5]]
  ] as [number, number[]][]) {
    const batchId = randomUUID();
    await pool.query('INSERT INTO metric_batches (batch_id, host_id, sequence, accepted_at) VALUES ($1, $2, 1, $3)', [batchId, hostId, ago(batchAge)]);
    for (const age of sampleAges) {
      await pool.query(
        `INSERT INTO metric_samples (tenant_id, host_id, batch_id, name, value, unit, observed_at, received_at)
         VALUES ($1, $2, $3, 'cpu_percent', 10, 'percent', $4, $4)`,
        [tenantId, hostId, batchId, ago(age)]
      );
    }
  }
  // Resolved long ago (expires), resolved recently (kept), open and old (kept).
  const oldResolved = await makeIncidentWithIntents(pool, tenantId, hostId);
  await pool.query(`UPDATE incidents SET status = 'resolved', opened_at = $2, resolved_at = $2 WHERE id = $1`, [oldResolved.incidentId, ago(100)]);
  await pool.query(`INSERT INTO incident_notes (incident_id, tenant_id, author_id, body) VALUES ($1, $2, $3, 'note')`, [oldResolved.incidentId, tenantId, adminId]);
  await pool.query(`INSERT INTO incident_events (incident_id, tenant_id, event_type) VALUES ($1, $2, 'opened')`, [oldResolved.incidentId, tenantId]);
  await pool.query(`INSERT INTO notification_attempts (intent_id, tenant_id, outcome) VALUES ($1, $2, 'sent')`, [oldResolved.intents.email, tenantId]);
  const recentResolved = await makeIncidentWithIntents(pool, tenantId, hostId);
  await pool.query(`UPDATE incidents SET status = 'resolved', resolved_at = $2 WHERE id = $1`, [recentResolved.incidentId, ago(10)]);
  const oldOpen = await makeIncidentWithIntents(pool, tenantId, hostId);
  await pool.query(`UPDATE incidents SET opened_at = $2 WHERE id = $1`, [oldOpen.incidentId, ago(400)]);
  for (const age of [200, 1]) {
    await pool.query(
      `INSERT INTO audit_events (tenant_id, action, subject_type, subject_id, created_at) VALUES ($1, 'test', 'tenant', $3, $2)`,
      [tenantId, ago(age), tenantId]
    );
  }
  return { hostId, oldResolved, recentResolved, oldOpen };
}

async function snapshot(tenantId: string) {
  const n = async (sql: string) => Number((await pool.query(sql, [tenantId])).rows[0].n);
  return {
    samples: await n('SELECT count(*) AS n FROM metric_samples WHERE tenant_id = $1'),
    batches: await n('SELECT count(*) AS n FROM metric_batches WHERE host_id IN (SELECT id FROM hosts WHERE tenant_id = $1)'),
    incidents: await n('SELECT count(*) AS n FROM incidents WHERE tenant_id = $1'),
    intents: await n('SELECT count(*) AS n FROM notification_intents WHERE tenant_id = $1'),
    notes: await n('SELECT count(*) AS n FROM incident_notes WHERE tenant_id = $1'),
    audit: await n('SELECT count(*) AS n FROM audit_events WHERE tenant_id = $1'),
    hosts: await n('SELECT count(*) AS n FROM hosts WHERE tenant_id = $1'),
    members: await n('SELECT count(*) AS n FROM tenant_memberships WHERE tenant_id = $1')
  };
}

test('dry run counts what would expire and deletes nothing', async () => {
  const a = await makeTenant(pool, 'A');
  await seed(a.tenantId, a.adminId);
  const before = await snapshot(a.tenantId);
  const result = await runRetention(pool, a.tenantId, DEFAULTS, { dryRun: true });
  assert.equal(result.dryRun, true);
  assert.deepEqual(result.counts, { metric_samples: 2, metric_batches: 1, incidents: 1, incident_children: 4, audit_events: 1 });
  assert.deepEqual(await snapshot(a.tenantId), before);
  const run = (await pool.query(`SELECT status, dry_run FROM lifecycle_job_runs WHERE tenant_id = $1`, [a.tenantId])).rows;
  assert.deepEqual(run, [{ status: 'succeeded', dry_run: true }]);
});

test('retention deletes only expired rows of the target tenant', async () => {
  const a = await makeTenant(pool, 'A');
  const b = await makeTenant(pool, 'B');
  const seededA = await seed(a.tenantId, a.adminId);
  await seed(b.tenantId, b.adminId);
  const bBefore = await snapshot(b.tenantId);

  const result = await runRetention(pool, a.tenantId, DEFAULTS, { dryRun: false, batchSize: 1 });
  assert.deepEqual(result.counts, { metric_samples: 2, metric_batches: 1, incidents: 1, incident_children: 5, audit_events: 1 });

  const aAfter = await snapshot(a.tenantId);
  assert.equal(aAfter.samples, 1);
  assert.equal(aAfter.batches, 1);
  assert.equal(aAfter.incidents, 2, 'recently resolved and open incidents are kept');
  assert.equal(aAfter.notes, 0);
  assert.equal(aAfter.audit, 1);
  const kept = (await pool.query('SELECT id FROM incidents WHERE tenant_id = $1 ORDER BY id', [a.tenantId])).rows.map((r) => r.id);
  assert.deepEqual(kept.sort(), [seededA.recentResolved.incidentId, seededA.oldOpen.incidentId].sort());

  assert.deepEqual(await snapshot(b.tenantId), bBefore, 'tenant B is untouched');

  // Re-running (e.g. a retried job) is a no-op.
  const again = await runRetention(pool, a.tenantId, DEFAULTS, { dryRun: false });
  assert.ok(Object.values(again.counts).every((n) => n === 0));
});

test('a retention run that fails part-way keeps its progress and the next run finishes the job', async () => {
  const a = await makeTenant(pool, 'A');
  const b = await makeTenant(pool, 'B');
  await seed(a.tenantId, a.adminId);
  await seed(b.tenantId, b.adminId);
  const aBefore = await snapshot(a.tenantId);
  const bBefore = await snapshot(b.tenantId);

  // Fail the incident step, which runs after telemetry and before audit.
  await pool.query(`CREATE FUNCTION test_fail_note_delete() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'injected failure'; END; $$ LANGUAGE plpgsql`);
  await pool.query(`CREATE TRIGGER test_fail_note_delete BEFORE DELETE ON incident_notes
    FOR EACH ROW EXECUTE FUNCTION test_fail_note_delete()`);
  try {
    await assert.rejects(runRetention(pool, a.tenantId, DEFAULTS, { dryRun: false, batchSize: 1 }), /injected failure/);
  } finally {
    await pool.query('DROP TRIGGER test_fail_note_delete ON incident_notes');
    await pool.query('DROP FUNCTION test_fail_note_delete()');
  }

  const partial = await snapshot(a.tenantId);
  assert.equal(partial.samples, 1, 'telemetry deleted before the failure stays deleted');
  assert.equal(partial.batches, 1);
  assert.equal(partial.incidents, aBefore.incidents, 'the failed incident batch rolled back as a whole');
  assert.equal(partial.intents, aBefore.intents);
  assert.equal(partial.notes, aBefore.notes);
  assert.equal(partial.audit, aBefore.audit, 'steps after the failure did not run');
  const failed = (await pool.query(`SELECT status, error, counts FROM lifecycle_job_runs WHERE tenant_id = $1`, [a.tenantId])).rows;
  assert.equal(failed.length, 1);
  assert.equal(failed[0].status, 'failed');
  assert.match(failed[0].error, /injected failure/);
  assert.deepEqual(failed[0].counts, { metric_samples: 2, metric_batches: 1 });
  assert.deepEqual(await snapshot(b.tenantId), bBefore, 'tenant B is untouched');

  // The next run deletes only what is left and ends where a clean run would.
  const resumed = await runRetention(pool, a.tenantId, DEFAULTS, { dryRun: false, batchSize: 1 });
  assert.deepEqual(resumed.counts, { metric_samples: 0, metric_batches: 0, incidents: 1, incident_children: 5, audit_events: 1 });
  const done = await snapshot(a.tenantId);
  assert.deepEqual(
    { samples: done.samples, batches: done.batches, incidents: done.incidents, notes: done.notes, audit: done.audit },
    { samples: 1, batches: 1, incidents: 2, notes: 0, audit: 1 }
  );
  const check = await runRetention(pool, a.tenantId, DEFAULTS, { dryRun: true });
  assert.ok(Object.values(check.counts).every((n) => n === 0), 'a dry run after the resumed run finds nothing left');
  assert.deepEqual(await snapshot(b.tenantId), bBefore, 'tenant B is still untouched');
});

test('per-tenant policy overrides the deployment defaults for that tenant only', async () => {
  const a = await makeTenant(pool, 'A');
  const b = await makeTenant(pool, 'B');
  await seed(a.tenantId, a.adminId);
  await seed(b.tenantId, b.adminId);
  await pool.query(`INSERT INTO tenant_retention_policies (tenant_id, telemetry_days) VALUES ($1, 3)`, [a.tenantId]);
  const { results, failures } = await runRetentionForAllTenants(pool, DEFAULTS, { dryRun: false });
  assert.deepEqual(failures, []);
  assert.equal(results.length, 2);
  assert.equal((await snapshot(a.tenantId)).samples, 0, '3-day policy removes the 5-day-old sample');
  assert.equal((await snapshot(b.tenantId)).samples, 1, 'default 30-day policy keeps it');
});

test('audit stays append-only outside the lifecycle jobs', async () => {
  const a = await makeTenant(pool, 'A');
  await pool.query(`INSERT INTO audit_events (tenant_id, action, subject_type, subject_id) VALUES ($1, 'x', 'tenant', $2)`, [a.tenantId, a.tenantId]);
  await assert.rejects(pool.query('DELETE FROM audit_events WHERE tenant_id = $1', [a.tenantId]), /append-only/);
  await assert.rejects(pool.query(`UPDATE audit_events SET action = 'y' WHERE tenant_id = $1`, [a.tenantId]), /append-only/);
});

test('tenant purge removes every row of one tenant; shared users and other tenants are kept', async () => {
  const a = await makeTenant(pool, 'A');
  const b = await makeTenant(pool, 'B');
  await seed(a.tenantId, a.adminId);
  await seed(b.tenantId, b.adminId);
  // A user who is a member of both tenants must survive A's purge.
  const shared = await addUser(pool, a.tenantId, 'analyst');
  await pool.query(`INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, 'analyst')`, [b.tenantId, shared.id]);
  await pool.query(
    `INSERT INTO webpush_subscriptions (tenant_id, user_id, endpoint, p256dh, auth) VALUES ($1, $2, 'https://push.example.invalid/a', 'k', 'a')`,
    [a.tenantId, a.adminId]
  );
  const bBefore = await snapshot(b.tenantId);

  const dry = await purgeTenant(pool, a.tenantId, { dryRun: true });
  assert.ok(dry.counts.metric_samples > 0 && dry.counts.hosts === 1);
  assert.equal((await snapshot(a.tenantId)).hosts, 1, 'dry run deletes nothing');

  await purgeTenant(pool, a.tenantId, { dryRun: false, batchSize: 1 });
  const aAfter = await snapshot(a.tenantId);
  assert.ok(Object.values(aAfter).every((n) => n === 0), JSON.stringify(aAfter));
  for (const table of ['webpush_subscriptions', 'agent_credentials', 'enrollment_tokens', 'alert_policies', 'notification_attempts']) {
    assert.equal(Number((await pool.query(`SELECT count(*) AS n FROM ${table} WHERE tenant_id = $1`, [a.tenantId])).rows[0].n), 0, table);
  }
  const tenantRow = (await pool.query('SELECT name, deleted_at FROM tenants WHERE id = $1', [a.tenantId])).rows[0];
  assert.equal(tenantRow.name, '[deleted]');
  assert.ok(tenantRow.deleted_at);

  const users = (await pool.query('SELECT id FROM users WHERE id = ANY($1::uuid[])', [[a.adminId, a.analystId, a.readOnlyId, shared.id]])).rows.map((r) => r.id);
  assert.deepEqual(users, [shared.id], 'only the user who still belongs to tenant B remains');
  assert.deepEqual(await snapshot(b.tenantId), bBefore, 'tenant B is untouched');

  // A retry after completion is harmless.
  const again = await purgeTenant(pool, a.tenantId, { dryRun: false });
  assert.ok(Object.values(again.counts).every((n) => n === 0));
});

test('purge removes agent access before telemetry, so reporting agents cannot block it', () => {
  const order = PURGE_STEPS.map((step) => step.name);
  for (const access of ['agent_credentials', 'enrollment_tokens']) {
    assert.ok(order.indexOf(access) < order.indexOf('metric_samples'), `${access} before metric_samples`);
  }
});

test('a purge that fails while removing users keeps the memberships, and a re-run removes the users', async () => {
  const a = await makeTenant(pool, 'A');
  await seed(a.tenantId, a.adminId);
  await pool.query(`CREATE OR REPLACE FUNCTION test_block_user_delete() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'simulated failure'; END $$ LANGUAGE plpgsql`);
  await pool.query('CREATE TRIGGER test_block_user_delete BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION test_block_user_delete()');
  try {
    await assert.rejects(purgeTenant(pool, a.tenantId, { dryRun: false }), /simulated failure/);
  } finally {
    await pool.query('DROP TRIGGER test_block_user_delete ON users');
    await pool.query('DROP FUNCTION test_block_user_delete()');
  }
  const members = await pool.query('SELECT count(*)::int AS n FROM tenant_memberships WHERE tenant_id = $1', [a.tenantId]);
  assert.ok(members.rows[0].n > 0, 'memberships are rolled back with the failed users step');

  const rerun = await purgeTenant(pool, a.tenantId, { dryRun: false });
  assert.ok(rerun.counts.users > 0);
  const left = await pool.query('SELECT count(*)::int AS n FROM users WHERE id = ANY($1::uuid[])', [[a.adminId, a.analystId, a.readOnlyId]]);
  assert.equal(left.rows[0].n, 0, 'the re-run removes the users the first run could not');
});

test('deletion requests: confirmation, grace period, cancel, and execution of due requests only', async () => {
  const a = await makeTenant(pool, 'A');
  const b = await makeTenant(pool, 'B');
  await seed(a.tenantId, a.adminId);
  await seed(b.tenantId, b.adminId);
  const app = createApp(pool, { jwtSecret: JWT_SECRET, tenantDeletionGraceDays: 7, metricsToken: 'metrics-test-token' });
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const path = `/v1/tenants/${a.tenantId}/deletion-request`;
    assert.equal((await request(baseUrl, 'POST', path, {}, a.adminToken)).status, 400, 'confirmation required');
    assert.equal((await request(baseUrl, 'POST', path, { confirmTenantId: a.tenantId }, b.adminToken)).status, 403, 'other tenant admin');
    const analystToken = (await addUser(pool, a.tenantId, 'analyst')).token;
    assert.equal((await request(baseUrl, 'POST', path, { confirmTenantId: a.tenantId }, analystToken)).status, 403, 'analyst');
    const created = await request(baseUrl, 'POST', path, { confirmTenantId: a.tenantId }, a.adminToken);
    assert.equal(created.status, 201);
    assert.equal((await request(baseUrl, 'POST', path, { confirmTenantId: a.tenantId }, a.adminToken)).status, 409);

    // Not due yet.
    let due = await runDueTenantDeletions(pool, { dryRun: false });
    assert.equal(due.results.length, 0);
    // Cancel and re-request.
    assert.equal((await request(baseUrl, 'DELETE', path, undefined, a.adminToken)).status, 200);
    assert.equal((await request(baseUrl, 'POST', path, { confirmTenantId: a.tenantId }, a.adminToken)).status, 201);

    due = await runDueTenantDeletions(pool, { dryRun: false, now: new Date(Date.now() + 8 * DAY) });
    assert.deepEqual(due.failures, []);
    assert.deepEqual(due.results.map((r) => r.tenantId), [a.tenantId]);
    assert.equal((await snapshot(a.tenantId)).hosts, 0);
    assert.equal((await snapshot(b.tenantId)).hosts, 1);
    const statuses = (await pool.query('SELECT status FROM tenant_deletion_requests WHERE tenant_id = $1 ORDER BY requested_at', [a.tenantId])).rows.map((r) => r.status);
    assert.deepEqual(statuses, ['cancelled', 'completed']);

    // Once a request is due it can no longer be cancelled: the job may be purging.
    const bPath = `/v1/tenants/${b.tenantId}/deletion-request`;
    assert.equal((await request(baseUrl, 'POST', bPath, { confirmTenantId: b.tenantId }, b.adminToken)).status, 201);
    await pool.query(`UPDATE tenant_deletion_requests SET execute_after = now() - interval '1 minute' WHERE tenant_id = $1`, [b.tenantId]);
    const late = await request(baseUrl, 'DELETE', bPath, undefined, b.adminToken);
    assert.equal(late.status, 409);
    assert.equal(late.json.error, 'deletion_in_progress');
    await pool.query(`UPDATE tenant_deletion_requests SET status = 'cancelled' WHERE tenant_id = $1`, [b.tenantId]);

    // Retention policy endpoints and metrics.
    const put = await request(baseUrl, 'PUT', `/v1/tenants/${b.tenantId}/retention`, { telemetryDays: 14 }, b.adminToken);
    assert.equal(put.status, 200);
    assert.equal((put.json.policy as { telemetryDays: number }).telemetryDays, 14);
    assert.equal((await request(baseUrl, 'PUT', `/v1/tenants/${b.tenantId}/retention`, { telemetryDays: 0 }, b.adminToken)).status, 400);
    const get = await request(baseUrl, 'GET', `/v1/tenants/${b.tenantId}/retention`, undefined, b.adminToken);
    assert.equal(get.json.enforcementEnabled, false);
    const dry = await request(baseUrl, 'POST', `/v1/tenants/${b.tenantId}/retention/dry-run`, undefined, b.adminToken);
    assert.equal(dry.status, 200);
    assert.equal(dry.json.dryRun, true);

    assert.equal((await request(baseUrl, 'GET', '/metrics')).status, 401);
    const metrics = await request(baseUrl, 'GET', '/metrics', undefined, 'metrics-test-token');
    assert.equal(metrics.status, 200);
    assert.match(metrics.text, /servitor_database_up 1/);
    // Not "job": Prometheus would rename it to exported_job, because the scrape target sets its own job label.
    assert.match(metrics.text, /servitor_lifecycle_last_success_timestamp_seconds\{lifecycle_job="tenant_deletion"\} [1-9]/);
    assert.ok(!/servitor_lifecycle_\w+\{job=/.test(metrics.text), 'lifecycle metrics must not use the reserved job label');
    assert.match(metrics.text, /servitor_retention_enforcement_enabled 0/);
    assert.ok(!metrics.text.includes(a.tenantId) && !metrics.text.includes(b.tenantId), 'no tenant ids in metrics');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
