import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { testDatabaseUrl } from './testkit.js';
import { randomUUID } from 'node:crypto';
import { createApp, historyWindow, MAX_HISTORY_POINTS } from './server.js';
import { hashPassword, signJwt } from './auth.js';

// Integration tests for issue #8 against a real PostgreSQL 16 database.
// Requires DATABASE_URL to point at an empty test database (servitor_test).
// The server under test runs on an ephemeral port; Redis is never connected.

const DATABASE_URL = testDatabaseUrl();
const JWT_SECRET = 'test-jwt-secret-for-issue-8';

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 5 });
let baseUrl = '';
let server: ReturnType<ReturnType<typeof createApp>['listen']>;

async function applyMigrations(): Promise<void> {
  const { applyMigrations: applySchema } = await import('./schema.js');
  await applySchema(pool);
}

async function resetDb(): Promise<void> {
  await pool.query(
    'TRUNCATE lifecycle_job_runs, tenant_deletion_requests, tenant_retention_policies, webpush_subscriptions, notification_attempts, notification_intents, incident_notes, incident_events, alert_policy_versions, alert_policies, refresh_tokens, tenant_memberships, users, agent_credentials, enrollment_tokens, audit_events, metric_samples, metric_batches, incidents, hosts, tenants RESTART IDENTITY CASCADE'
  );
}

interface ReqOut {
  status: number;
  json: Record<string, unknown>;
  text: string;
}

async function req(
  method: string,
  path: string,
  body?: unknown,
  token?: string
): Promise<ReqOut> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = {};
  }
  return { status: res.status, json, text };
}

async function makeTenant(role: 'analyst' | 'read_only_manager' = 'analyst'): Promise<{
  tenantId: string;
  adminToken: string;
  adminId: string;
  userToken: string;
  userId: string;
}> {
  // Tenants are created directly: /v1/auth/register bootstraps only the
  // first user and then closes, so it cannot create a second tenant.
  const tenantId = randomUUID();
  await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Acme']);
  const adminEmail = `admin-${randomUUID()}@example.com`;
  const adminId = randomUUID();
  await pool.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [
    adminId,
    adminEmail,
    hashPassword('password-one')
  ]);
  await pool.query(
    'INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)',
    [tenantId, adminId, 'tenant_admin']
  );
  // Access tokens are signed directly rather than through /v1/auth/login:
  // the login route is rate limited per process (50 per 15 minutes), and
  // logging in twice per tenant here would make every new test eat into that
  // budget until a later test gets 429. Login itself is covered by
  // server.test.ts.
  const adminToken = signJwt(adminId, adminEmail, JWT_SECRET);

  const userEmail = `user-${randomUUID()}@example.com`;
  const userId = randomUUID();
  await pool.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [
    userId,
    userEmail,
    hashPassword('password-two')
  ]);
  await pool.query(
    'INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)',
    [tenantId, userId, role]
  );
  return { tenantId, adminToken, adminId, userToken: signJwt(userId, userEmail, JWT_SECRET), userId };
}

/** Insert a host row directly (enrollment is covered by server.test.ts). */
async function insertHost(tenantId: string, lastSeenAgoMs: number, agentVersion = '0.1.0'): Promise<string> {
  const hostId = randomUUID();
  await pool.query(
    `INSERT INTO hosts (id, tenant_id, agent_version, last_seen_at)
     VALUES ($1, $2, $3, now() - ($4 || ' milliseconds')::interval)`,
    [hostId, tenantId, agentVersion, String(lastSeenAgoMs)]
  );
  return hostId;
}

/** Insert one sample directly, with a controlled observed time. */
async function insertSample(
  tenantId: string,
  hostId: string,
  name: string,
  value: number,
  observedAgoMs: number
): Promise<void> {
  const batchId = randomUUID();
  await pool.query(
    `INSERT INTO metric_batches (batch_id, host_id, sequence) VALUES ($1, $2, 1)
     ON CONFLICT (batch_id) DO NOTHING`,
    [batchId, hostId]
  );
  await pool.query(
    `INSERT INTO metric_samples (tenant_id, host_id, batch_id, name, value, unit, observed_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() - ($7 || ' milliseconds')::interval)`,
    [tenantId, hostId, batchId, name, value, name === 'temperature_c' ? 'celsius' : 'percent', String(observedAgoMs)]
  );
}

async function makePolicy(
  tenantId: string,
  token: string,
  overrides: Record<string, unknown> = {}
): Promise<string> {
  const created = await req('POST', `/v1/tenants/${tenantId}/policies`, {
    name: 'Hot CPU',
    metric: 'temperature_c',
    warningThreshold: 70,
    criticalThreshold: 80,
    sustainedSeconds: 0,
    hysteresis: 5,
    enabled: true,
    ...overrides
  }, token);
  assert.equal(created.status, 201, JSON.stringify(created.json));
  return (created.json.policy as { id: string }).id;
}

async function listIncidents(tenantId: string, token: string): Promise<Record<string, unknown>[]> {
  const res = await req('GET', `/v1/tenants/${tenantId}/incidents`, undefined, token);
  assert.equal(res.status, 200);
  return res.json.incidents as Record<string, unknown>[];
}

before(async () => {
  process.env.NODE_ENV = 'test';
  await applyMigrations();
  const app = createApp(pool, { jwtSecret: JWT_SECRET });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

test('fleet view distinguishes healthy, stale, offline, and sensor-missing hosts', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const healthy = await insertHost(tenantId, 60_000);
  await insertSample(tenantId, healthy, 'temperature_c', 55, 30_000);
  await insertSample(tenantId, healthy, 'cpu_percent', 20, 30_000);
  const stale = await insertHost(tenantId, 60_000);
  await insertSample(tenantId, stale, 'temperature_c', 55, 10 * 60_000);
  const offline = await insertHost(tenantId, 40 * 60_000);
  await insertSample(tenantId, offline, 'temperature_c', 55, 40 * 60_000);
  const noSensor = await insertHost(tenantId, 60_000);
  await insertSample(tenantId, noSensor, 'cpu_percent', 20, 30_000);

  const fleet = await req('GET', `/v1/tenants/${tenantId}/fleet`, undefined, adminToken);
  assert.equal(fleet.status, 200);
  const hosts = fleet.json.hosts as Record<string, unknown>[];
  const byId = new Map(hosts.map((h) => [h.id as string, h]));
  assert.equal(byId.get(healthy)?.health, 'healthy');
  assert.equal(byId.get(stale)?.health, 'stale');
  assert.equal(byId.get(offline)?.health, 'offline');
  assert.equal(byId.get(noSensor)?.health, 'sensor_missing');
  const healthyHost = byId.get(healthy) as { sensors: Record<string, boolean>; latest: Record<string, { value: number }> };
  assert.equal(healthyHost.sensors.temperature_c, true);
  assert.equal(healthyHost.latest.temperature_c.value, 55);
  const counts = fleet.json.counts as Record<string, number>;
  assert.equal(counts.total, 4);
  assert.equal(counts.healthy, 1);
  assert.equal(counts.stale, 1);
  assert.equal(counts.offline, 1);
  assert.equal(counts.sensor_missing, 1);

  // Host detail with metric history.
  const detail = await req('GET', `/v1/tenants/${tenantId}/hosts/${healthy}?metric=temperature_c&limit=5`, undefined, adminToken);
  assert.equal(detail.status, 200);
  const history = detail.json.history as Record<string, unknown>[];
  assert.equal(history.length, 1);
  assert.equal(history[0].value, 55);
  const missing = await req('GET', `/v1/tenants/${tenantId}/hosts/${randomUUID()}`, undefined, adminToken);
  assert.equal(missing.status, 404);
});

test('host history: buckets avg/min/max per window and leaves gaps out', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const other = await makeTenant();
  const hostId = await insertHost(tenantId, 60_000);
  const batchId = randomUUID();
  await pool.query('INSERT INTO metric_batches (batch_id, host_id, sequence) VALUES ($1, $2, 1)', [batchId, hostId]);
  const at = async (name: string, value: number, observedAt: string) =>
    pool.query(
      `INSERT INTO metric_samples (tenant_id, host_id, batch_id, name, value, unit, observed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [tenantId, hostId, batchId, name, value, name === 'temperature_c' ? 'celsius' : 'percent', observedAt]
    );
  await at('temperature_c', 50, '2026-12-01T10:00:10Z');
  await at('temperature_c', 60, '2026-12-01T10:04:50Z');
  // 10:05-10:15 has no samples (host offline): no point for those buckets.
  await at('temperature_c', 70, '2026-12-01T10:15:00Z');
  await at('temperature_c', 99, '2026-12-01T11:00:00Z'); // `to` is exclusive
  await at('cpu_percent', 99, '2026-12-01T10:01:00Z'); // another metric

  const path = `/v1/tenants/${tenantId}/hosts/${hostId}/history`;
  const window = 'from=2026-12-01T10:00:00Z&to=2026-12-01T11:00:00Z';
  const res = await req('GET', `${path}?metric=temperature_c&${window}&bucket=300`, undefined, adminToken);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.unit, 'celsius');
  assert.equal(res.json.bucketSeconds, 300);
  assert.deepEqual(res.json.points, [
    { start: '2026-12-01T10:00:00.000Z', avg: 55, min: 50, max: 60, count: 2 },
    { start: '2026-12-01T10:15:00.000Z', avg: 70, min: 70, max: 70, count: 1 }
  ]);

  // Without a bucket, a one-hour window gets the smallest standard width.
  const auto = await req('GET', `${path}?metric=temperature_c&${window}`, undefined, adminToken);
  assert.equal(auto.status, 200);
  assert.equal(auto.json.bucketSeconds, 60);
  assert.equal((auto.json.points as unknown[]).length, 3);

  // Bad input, unknown host, and another tenant.
  for (const q of [
    'metric=disk_percent',
    `metric=temperature_c&from=2026-12-01T11:00:00Z&to=2026-12-01T10:00:00Z`,
    `metric=temperature_c&from=2026-01-01T00:00:00Z&to=2026-12-01T00:00:00Z`,
    `metric=temperature_c&${window}&bucket=30`,
    `metric=temperature_c&from=not-a-date`
  ]) {
    const bad = await req('GET', `${path}?${q}`, undefined, adminToken);
    assert.equal(bad.status, 400, q);
  }
  const unknown = await req('GET', `/v1/tenants/${tenantId}/hosts/${randomUUID()}/history?metric=temperature_c`, undefined, adminToken);
  assert.equal(unknown.status, 404);
  const crossTenant = await req('GET', `${path}?metric=temperature_c`, undefined, other.adminToken);
  assert.equal(crossTenant.status, 403);
  const otherTenantPath = await req('GET', `/v1/tenants/${other.tenantId}/hosts/${hostId}/history?metric=temperature_c`, undefined, other.adminToken);
  assert.equal(otherTenantPath.status, 404);
  const noAuth = await req('GET', `${path}?metric=temperature_c`);
  assert.equal(noAuth.status, 401);
});

test('host history window: defaults, bucket choice, and limits', () => {
  const now = Date.parse('2026-12-13T12:00:00Z');
  const day = historyWindow({}, now);
  assert.ok(!('error' in day));
  assert.equal(day.to.toISOString(), '2026-12-13T12:00:00.000Z');
  assert.equal(day.from.toISOString(), '2026-12-12T12:00:00.000Z');
  assert.equal(day.bucketSeconds, 900); // 96 points for a day
  const week = historyWindow({ from: '2026-12-06T12:00:00Z', to: '2026-12-13T12:00:00Z' }, now);
  assert.ok(!('error' in week));
  assert.equal(week.bucketSeconds, 3600); // 168 points for a week
  const quarter = historyWindow({ from: '2026-09-12T12:00:00Z', to: '2026-12-13T12:00:00Z' }, now);
  assert.ok(!('error' in quarter));
  assert.equal(quarter.bucketSeconds, 43200);
  assert.deepEqual(historyWindow({ from: '2026-12-13T12:00:00Z', to: '2026-12-13T12:00:00Z' }, now), { error: 'invalid_range' });
  assert.deepEqual(historyWindow({ from: '2026-01-01T00:00:00Z' }, now), { error: 'range_too_long' });
  const tooFine = historyWindow({ from: '2026-12-01T00:00:00Z', to: '2026-12-13T00:00:00Z', bucket: 60 }, now);
  assert.deepEqual(tooFine, { error: 'too_many_points' });
  // An explicit bucket at the limit is accepted.
  const atLimit = historyWindow({ from: '2026-12-13T00:00:00Z', to: new Date(Date.parse('2026-12-13T00:00:00Z') + MAX_HISTORY_POINTS * 60_000).toISOString(), bucket: 60 }, now);
  assert.ok(!('error' in atLimit));
});

test('policy validation, versioning, and role/tenant enforcement', async () => {
  await resetDb();
  const { tenantId, adminToken, userToken } = await makeTenant();
  const other = await makeTenant();

  const badOrder = await req('POST', `/v1/tenants/${tenantId}/policies`, {
    name: 'Bad', metric: 'temperature_c', warningThreshold: 80, criticalThreshold: 70
  }, adminToken);
  assert.equal(badOrder.status, 400);
  assert.equal(badOrder.json.error, 'invalid_policy');

  const badHysteresis = await req('POST', `/v1/tenants/${tenantId}/policies`, {
    name: 'Bad', metric: 'temperature_c', warningThreshold: 70, criticalThreshold: 80, hysteresis: 10
  }, adminToken);
  assert.equal(badHysteresis.status, 400);

  // read_only_manager cannot create policies.
  const ro = await makeTenant('read_only_manager');
  const denied = await req('POST', `/v1/tenants/${ro.tenantId}/policies`, {
    name: 'X', metric: 'temperature_c', warningThreshold: 70, criticalThreshold: 80
  }, ro.userToken);
  assert.equal(denied.status, 403);

  // Cross-tenant creation is forbidden.
  const cross = await req('POST', `/v1/tenants/${tenantId}/policies`, {
    name: 'X', metric: 'temperature_c', warningThreshold: 70, criticalThreshold: 80
  }, other.adminToken);
  assert.equal(cross.status, 403);

  const policyId = await makePolicy(tenantId, adminToken);
  const patched = await req('PATCH', `/v1/tenants/${tenantId}/policies/${policyId}`, {
    warningThreshold: 65
  }, adminToken);
  assert.equal(patched.status, 200);
  assert.equal((patched.json.policy as { version: number }).version, 2);
  const versions = await pool.query('SELECT version FROM alert_policy_versions WHERE policy_id = $1 ORDER BY version', [policyId]);
  assert.deepEqual(versions.rows.map((r) => r.version), [1, 2]);

  // A PATCH changes only the fields it names; the rest keep their values.
  const tuned = await makePolicy(tenantId, adminToken, { sustainedSeconds: 300, hysteresis: 2, enabled: false });
  const partial = await req('PATCH', `/v1/tenants/${tenantId}/policies/${tuned}`, { warningThreshold: 65 }, adminToken);
  assert.equal(partial.status, 200);
  const kept = partial.json.policy as { sustainedSeconds: number; hysteresis: number; enabled: boolean; warningThreshold: number };
  assert.equal(Number(kept.warningThreshold), 65);
  assert.equal(Number(kept.sustainedSeconds), 300);
  assert.equal(Number(kept.hysteresis), 2);
  assert.equal(kept.enabled, false);

  // Analysts may read policies but not change them.
  const analystPatch = await req('PATCH', `/v1/tenants/${tenantId}/policies/${policyId}`, { warningThreshold: 60 }, userToken);
  assert.equal(analystPatch.status, 403);
  const listed = await req('GET', `/v1/tenants/${tenantId}/policies`, undefined, userToken);
  assert.equal(listed.status, 200);
  assert.equal((listed.json.policies as unknown[]).length, 2);
});

test('evaluation opens, dedups, escalates, de-escalates, and recovers with hysteresis', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const hostId = await insertHost(tenantId, 60_000);
  await makePolicy(tenantId, adminToken, { warningThreshold: 70, criticalThreshold: 80, hysteresis: 5, sustainedSeconds: 0 });

  // Warning breach opens one incident.
  await insertSample(tenantId, hostId, 'temperature_c', 75, 10_000);
  let evaluated = await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  assert.equal(evaluated.status, 200);
  assert.equal(evaluated.json.incidentsOpened, 1);
  let incidents = await listIncidents(tenantId, adminToken);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].severity, 'warning');
  assert.equal(incidents[0].status, 'open');

  // Re-evaluation with the same breach does not duplicate.
  evaluated = await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  assert.equal(evaluated.json.incidentsOpened, 0);
  incidents = await listIncidents(tenantId, adminToken);
  assert.equal(incidents.length, 1);

  // Rise to critical escalates the same incident.
  await insertSample(tenantId, hostId, 'temperature_c', 85, 5_000);
  evaluated = await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  assert.equal(evaluated.json.incidentsEscalated, 1);
  incidents = await listIncidents(tenantId, adminToken);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].severity, 'critical');

  // Fall back to warning de-escalates instead of resolving.
  await insertSample(tenantId, hostId, 'temperature_c', 75, 5_000);
  evaluated = await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  incidents = await listIncidents(tenantId, adminToken);
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].severity, 'warning');
  assert.equal(incidents[0].status, 'open');

  // Inside the hysteresis band (65..70) the incident stays open.
  await insertSample(tenantId, hostId, 'temperature_c', 68, 5_000);
  evaluated = await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  assert.equal(evaluated.json.incidentsRecovered, 0);
  incidents = await listIncidents(tenantId, adminToken);
  assert.equal(incidents[0].status, 'open');

  // Below warning minus hysteresis (65) it recovers.
  await insertSample(tenantId, hostId, 'temperature_c', 60, 5_000);
  evaluated = await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  assert.equal(evaluated.json.incidentsRecovered, 1);
  incidents = await listIncidents(tenantId, adminToken);
  assert.equal(incidents[0].status, 'resolved');
  assert.ok(incidents[0].resolvedAt);

  // A new breach after resolution opens a new incident.
  await insertSample(tenantId, hostId, 'temperature_c', 85, 5_000);
  evaluated = await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  assert.equal(evaluated.json.incidentsOpened, 1);
  incidents = await listIncidents(tenantId, adminToken);
  assert.equal(incidents.length, 2);
});

test('sustained-duration conditions gate incident opening', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const hostId = await insertHost(tenantId, 60_000);
  await makePolicy(tenantId, adminToken, { warningThreshold: 70, criticalThreshold: 80, sustainedSeconds: 60 });

  // Only 10 s of breaching history: no incident yet.
  await insertSample(tenantId, hostId, 'temperature_c', 75, 10_000);
  await insertSample(tenantId, hostId, 'temperature_c', 75, 5_000);
  let evaluated = await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  assert.equal(evaluated.json.incidentsOpened, 0);

  // Breach history now spans 60 s: incident opens.
  await insertSample(tenantId, hostId, 'temperature_c', 75, 70_000);
  evaluated = await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  assert.equal(evaluated.json.incidentsOpened, 1);
});

/** One agent batch: several temperature sensors sharing a batch id. */
async function insertSensorBatch(tenantId: string, hostId: string, values: number[], observedAgoMs: number): Promise<void> {
  const batchId = randomUUID();
  await pool.query('INSERT INTO metric_batches (batch_id, host_id, sequence) VALUES ($1, $2, 1)', [batchId, hostId]);
  for (const [i, value] of values.entries()) {
    await pool.query(
      `INSERT INTO metric_samples (tenant_id, host_id, batch_id, name, value, unit, source, observed_at)
       VALUES ($1, $2, $3, 'temperature_c', $4, 'celsius', $5, now() - ($6 || ' milliseconds')::interval)`,
      [tenantId, hostId, batchId, value, `hwmon0/coretemp/Core ${i}`, String(observedAgoMs)]
    );
  }
}

test('sustained conditions hold over a dense window of multi-sensor batches', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const hostId = await insertHost(tenantId, 60_000);
  await makePolicy(tenantId, adminToken, { warningThreshold: 70, criticalThreshold: 80, hysteresis: 0, sustainedSeconds: 300 });

  // A real agent: one batch every 5 s, ten sensors per batch, for 400 s.
  // The hottest sensor breaches the whole time; the others stay cool.
  const cool = Array.from({ length: 9 }, () => 40);
  for (let ago = 400_000; ago >= 5_000; ago -= 5_000) {
    await insertSensorBatch(tenantId, hostId, [75, ...cool], ago);
  }
  let evaluated = await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  assert.equal(evaluated.json.incidentsOpened, 1);
  const incidents = await listIncidents(tenantId, adminToken);
  assert.equal(incidents[0].severity, 'warning');

  // A second host whose hottest sensor dipped below warning inside the
  // window does not open an incident.
  const dipped = await insertHost(tenantId, 60_000);
  for (let ago = 400_000; ago >= 5_000; ago -= 5_000) {
    await insertSensorBatch(tenantId, dipped, [ago === 100_000 ? 60 : 75, ...cool], ago);
  }
  evaluated = await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  assert.equal(evaluated.json.incidentsOpened, 0);
});

test('notification intents are deduped and stay pending without a transport', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const hostId = await insertHost(tenantId, 60_000);
  await makePolicy(tenantId, adminToken, { sustainedSeconds: 0 });
  await insertSample(tenantId, hostId, 'temperature_c', 85, 5_000);
  await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  const incidents = await listIncidents(tenantId, adminToken);
  const incidentId = incidents[0].id as string;
  const intents = await pool.query(
    'SELECT channel, status FROM notification_intents WHERE incident_id = $1 ORDER BY channel',
    [incidentId]
  );
  assert.deepEqual(intents.rows.map((r) => r.channel), ['email', 'webpush']);
  assert.ok(intents.rows.every((r) => r.status === 'pending'));
  const attempts = await pool.query(
    `SELECT outcome, detail FROM notification_attempts
     WHERE intent_id IN (SELECT id FROM notification_intents WHERE incident_id = $1)`,
    [incidentId]
  );
  // No transport is configured in this app, so nothing was attempted and
  // the intents are kept for delivery once a channel is configured.
  assert.equal(attempts.rows.length, 0);

  // Re-evaluation creates no duplicate intents.
  await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  const again = await pool.query('SELECT count(*)::int AS n FROM notification_intents WHERE incident_id = $1', [incidentId]);
  assert.equal(again.rows[0].n, 2);
});

test('telemetry ingestion evaluates policy and records a pending notification intent', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  await makePolicy(tenantId, adminToken, { sustainedSeconds: 0 });

  const hostId = randomUUID();
  const enrollment = await req(
    'POST',
    '/v1/admin/enrollments',
    { tenantId, hostId },
    adminToken
  );
  assert.equal(enrollment.status, 201);
  const enrolled = await req('POST', '/v1/agents/enroll', {
    enrollmentToken: enrollment.json.enrollmentToken,
    hostId
  });
  assert.equal(enrolled.status, 201);

  const ingested = await req(
    'POST',
    '/v1/telemetry',
    {
      hostId,
      agentVersion: 'ci-test',
      sequence: 1,
      batchId: randomUUID(),
      metrics: [
        { name: 'temperature_c', value: 85, unit: 'celsius', observedAt: new Date().toISOString() }
      ]
    },
    enrolled.json.credential as string
  );
  assert.equal(ingested.status, 202);

  let incidentId: string | undefined;
  for (let attempt = 0; attempt < 40 && !incidentId; attempt++) {
    const incidents = await listIncidents(tenantId, adminToken);
    incidentId = incidents[0]?.id as string | undefined;
    if (!incidentId) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(incidentId, 'telemetry ingestion should open an incident');
  const incidents = await listIncidents(tenantId, adminToken);
  assert.equal(incidents[0]?.status, 'open');

  const attempts = await pool.query(
    `SELECT outcome, detail FROM notification_attempts
     WHERE intent_id IN (SELECT id FROM notification_intents WHERE incident_id = $1)`,
    [incidentId]
  );
  assert.equal(attempts.rows.length, 0);
  const intents = await pool.query('SELECT status FROM notification_intents WHERE incident_id = $1', [incidentId]);
  assert.equal(intents.rows.length, 2);
  assert.ok(intents.rows.every((row) => row.status === 'pending'));
});

test('disabling a policy or changing its metric closes its open incidents', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const hostId = await insertHost(tenantId, 60_000);
  const disabled = await makePolicy(tenantId, adminToken, { name: 'Temp', warningThreshold: 70, criticalThreshold: 80 });
  const switched = await makePolicy(tenantId, adminToken, {
    name: 'CPU', metric: 'cpu_percent', warningThreshold: 70, criticalThreshold: 90, hysteresis: 5
  });
  const untouched = await makePolicy(tenantId, adminToken, {
    name: 'Memory', metric: 'memory_percent', warningThreshold: 70, criticalThreshold: 90, hysteresis: 5
  });
  await insertSample(tenantId, hostId, 'temperature_c', 75, 5_000);
  await insertSample(tenantId, hostId, 'cpu_percent', 80, 5_000);
  await insertSample(tenantId, hostId, 'memory_percent', 80, 5_000);
  const evaluated = await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  assert.equal(evaluated.json.incidentsOpened, 3);

  // A threshold change keeps incidents open; disabling closes them.
  const tuned = await req('PATCH', `/v1/tenants/${tenantId}/policies/${disabled}`, { name: 'Temperature' }, adminToken);
  assert.equal(tuned.json.incidentsClosed, 0);
  const off = await req('PATCH', `/v1/tenants/${tenantId}/policies/${disabled}`, { enabled: false }, adminToken);
  assert.equal(off.status, 200);
  assert.equal(off.json.incidentsClosed, 1);
  const moved = await req('PATCH', `/v1/tenants/${tenantId}/policies/${switched}`, { metric: 'memory_percent' }, adminToken);
  assert.equal(moved.json.incidentsClosed, 1);

  const rows = await pool.query(
    `SELECT policy_id AS "policyId", status, resolved_at AS "resolvedAt" FROM incidents WHERE tenant_id = $1`,
    [tenantId]
  );
  const byPolicy = new Map(rows.rows.map((r) => [r.policyId as string, r]));
  assert.equal(byPolicy.get(disabled)?.status, 'resolved');
  assert.ok(byPolicy.get(disabled)?.resolvedAt);
  assert.equal(byPolicy.get(switched)?.status, 'resolved');
  assert.equal(byPolicy.get(untouched)?.status, 'open', "another policy's incident stays open");

  const trail = await pool.query(
    `SELECT details->>'reason' AS reason FROM audit_events WHERE tenant_id = $1 AND action = 'incident_resolved' ORDER BY id`,
    [tenantId]
  );
  assert.deepEqual(trail.rows.map((r) => r.reason), ['policy_disabled', 'policy_metric_changed']);
  const events = await pool.query(`SELECT count(*)::int AS n FROM incident_events WHERE tenant_id = $1 AND event_type = 'resolved'`, [tenantId]);
  assert.equal(events.rows[0].n, 2);
});

test('incident workflow: acknowledge, assign, notes, severity, resolve', async () => {
  await resetDb();
  const { tenantId, adminToken, userToken, userId } = await makeTenant();
  const ro = await makeTenant('read_only_manager');
  const hostId = await insertHost(tenantId, 60_000);
  await makePolicy(tenantId, adminToken, { sustainedSeconds: 0 });
  await insertSample(tenantId, hostId, 'temperature_c', 85, 5_000);
  await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  const incidents = await listIncidents(tenantId, adminToken);
  const incidentId = incidents[0].id as string;

  // read_only_manager cannot act on incidents.
  const roAck = await req('POST', `/v1/tenants/${ro.tenantId}/incidents/${incidentId}/acknowledge`, undefined, ro.userToken);
  assert.equal(roAck.status, 403);

  const ack = await req('POST', `/v1/tenants/${tenantId}/incidents/${incidentId}/acknowledge`, undefined, userToken);
  assert.equal(ack.status, 200);
  const assign = await req('POST', `/v1/tenants/${tenantId}/incidents/${incidentId}/assign`, { userId }, userToken);
  assert.equal(assign.status, 200);
  const note = await req('POST', `/v1/tenants/${tenantId}/incidents/${incidentId}/notes`, { body: 'Fan checked, dust in heatsink.' }, userToken);
  assert.equal(note.status, 201);
  const severity = await req('POST', `/v1/tenants/${tenantId}/incidents/${incidentId}/severity`, { severity: 'warning' }, userToken);
  assert.equal(severity.status, 200);

  const detail = await req('GET', `/v1/tenants/${tenantId}/incidents/${incidentId}`, undefined, adminToken);
  assert.equal(detail.status, 200);
  const incident = detail.json.incident as Record<string, unknown>;
  assert.equal(incident.status, 'in_progress');
  assert.equal(incident.assignedTo, userId);
  assert.equal(incident.severity, 'warning');
  assert.ok(incident.acknowledgedAt);
  const notes = detail.json.notes as Record<string, unknown>[];
  assert.equal(notes.length, 1);
  assert.equal(notes[0].body, 'Fan checked, dust in heatsink.');
  const events = detail.json.events as Record<string, unknown>[];
  assert.deepEqual(
    events.map((e) => e.eventType),
    ['opened', 'acknowledged', 'assigned', 'note_added', 'severity_changed']
  );

  // Cross-tenant incident access returns 404: the caller is a legitimate
  // member of the URL tenant, but the incident is not theirs, so its
  // existence is not revealed.
  const other = await makeTenant();
  const cross = await req('GET', `/v1/tenants/${other.tenantId}/incidents/${incidentId}`, undefined, other.adminToken);
  assert.equal(cross.status, 404);

  const resolved = await req('POST', `/v1/tenants/${tenantId}/incidents/${incidentId}/resolve`, undefined, userToken);
  assert.equal(resolved.status, 200);
  const after = await req('GET', `/v1/tenants/${tenantId}/incidents/${incidentId}`, undefined, adminToken);
  assert.equal((after.json.incident as Record<string, unknown>).status, 'resolved');

  // Actions on a resolved incident are rejected.
  const lateAck = await req('POST', `/v1/tenants/${tenantId}/incidents/${incidentId}/acknowledge`, undefined, userToken);
  assert.equal(lateAck.status, 400);
});

test('tenant members are listed with their roles, to members of that tenant only', async () => {
  await resetDb();
  const t = await makeTenant('read_only_manager');
  const other = await makeTenant('analyst');

  const listed = await req('GET', `/v1/tenants/${t.tenantId}/members`, undefined, t.userToken);
  assert.equal(listed.status, 200);
  const members = listed.json.members as { id: string; email: string; role: string }[];
  assert.deepEqual(
    members.map((m) => [m.id, m.role]).sort(),
    [
      [t.adminId, 'tenant_admin'],
      [t.userId, 'read_only_manager']
    ].sort()
  );
  assert.ok(members.every((m) => m.email.endsWith('@example.com')));
  assert.ok(members.every((m) => !('password_hash' in m) && !('passwordHash' in m)));

  const cross = await req('GET', `/v1/tenants/${t.tenantId}/members`, undefined, other.userToken);
  assert.equal(cross.status, 403);
  const anonymous = await req('GET', `/v1/tenants/${t.tenantId}/members`);
  assert.equal(anonymous.status, 401);
});

test('an evaluation waits for a concurrent resolve and does not act on the resolved incident', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const hostId = await insertHost(tenantId, 60_000);
  await makePolicy(tenantId, adminToken, { warningThreshold: 70, criticalThreshold: 80, hysteresis: 5 });
  await insertSample(tenantId, hostId, 'temperature_c', 75, 10_000);
  let evaluated = await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
  assert.equal(evaluated.json.incidentsOpened, 1);
  const [first] = await listIncidents(tenantId, adminToken);

  // A resolve holds the incident while the temperature reaches critical.
  const resolving = await pool.connect();
  try {
    await resolving.query('BEGIN');
    await resolving.query('SELECT id FROM incidents WHERE id = $1 FOR UPDATE', [first.id]);
    await resolving.query(`UPDATE incidents SET status = 'resolved', resolved_at = now() WHERE id = $1`, [first.id]);
    await insertSample(tenantId, hostId, 'temperature_c', 85, 1_000);
    const evaluation = req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await resolving.query('COMMIT');
    evaluated = await evaluation;
  } finally {
    resolving.release();
  }

  // The resolved incident was not escalated; the ongoing breach opened a new one.
  assert.equal(evaluated.json.incidentsEscalated, 0);
  assert.equal(evaluated.json.incidentsOpened, 1);
  const rows = await pool.query('SELECT id, status, severity FROM incidents WHERE tenant_id = $1 ORDER BY opened_at', [tenantId]);
  assert.deepEqual(rows.rows.map((r) => [r.status, r.severity]), [['resolved', 'warning'], ['open', 'critical']]);
  const events = await pool.query(
    `SELECT count(*)::int AS n FROM incident_events WHERE incident_id = $1 AND event_type = 'severity_changed'`,
    [first.id]
  );
  assert.equal(events.rows[0].n, 0);
});

test('audit history is append-only and readable per tenant', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const hostId = await insertHost(tenantId, 60_000);
  await makePolicy(tenantId, adminToken, { sustainedSeconds: 0 });
  await insertSample(tenantId, hostId, 'temperature_c', 85, 5_000);
  await req('POST', `/v1/tenants/${tenantId}/evaluate`, undefined, adminToken);

  const auditRes = await req('GET', `/v1/tenants/${tenantId}/audit`, undefined, adminToken);
  assert.equal(auditRes.status, 200);
  const actions = (auditRes.json.events as Record<string, unknown>[]).map((e) => e.action as string);
  assert.ok(actions.includes('policy_created'));
  assert.ok(actions.includes('incident_opened'));

  await assert.rejects(pool.query('UPDATE audit_events SET action = $1 WHERE tenant_id = $2', ['tampered', tenantId]));
  await assert.rejects(pool.query('DELETE FROM audit_events WHERE tenant_id = $1', [tenantId]));
  const still = await pool.query('SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1', [tenantId]);
  assert.ok(still.rows[0].n > 0);
});

test('fleet export is a tenant-scoped CSV and the SSE stream requires auth', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const other = await makeTenant();
  const hostId = await insertHost(tenantId, 60_000);
  await insertSample(tenantId, hostId, 'temperature_c', 55, 30_000);

  const csv = await req('GET', `/v1/tenants/${tenantId}/fleet/export`, undefined, adminToken);
  assert.equal(csv.status, 200);
  assert.ok(csv.text.startsWith('host_id,name,agent_version,last_seen_at,health,temperature_c,cpu_percent,memory_percent\n'));
  assert.ok(csv.text.includes(hostId));
  assert.ok(csv.text.includes('healthy'));

  const cross = await req('GET', `/v1/tenants/${tenantId}/fleet/export`, undefined, other.adminToken);
  assert.equal(cross.status, 403);

  const noAuth = await fetch(`${baseUrl}/v1/tenants/${tenantId}/fleet/stream`);
  assert.equal(noAuth.status, 401);
  await noAuth.text().catch(() => undefined);

  // Authenticated stream delivers a snapshot as the first event.
  const streamRes = await fetch(`${baseUrl}/v1/tenants/${tenantId}/fleet/stream`, {
    headers: { authorization: `Bearer ${adminToken}` }
  });
  assert.equal(streamRes.status, 200);
  assert.ok((streamRes.headers.get('content-type') ?? '').includes('text/event-stream'));
  const reader = streamRes.body?.getReader();
  assert.ok(reader);
  const first = await reader.read();
  const chunk = new TextDecoder().decode(first.value);
  assert.ok(chunk.startsWith('data: '));
  const snapshot = JSON.parse(chunk.slice('data: '.length).trim()) as Record<string, unknown>;
  assert.equal((snapshot.hosts as unknown[]).length, 1);
  await reader.cancel();
});

test('security: CSV export neutralizes spreadsheet formulas', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  await insertHost(tenantId, 60_000, '=HYPERLINK("http://evil.example","x")');
  const csv = await req('GET', `/v1/tenants/${tenantId}/fleet/export`, undefined, adminToken);
  assert.equal(csv.status, 200);
  assert.ok(csv.text.includes(`"'=HYPERLINK(""http://evil.example"",""x"")"`));
  assert.ok(!csv.text.includes(`,"=HYPERLINK`));
});

test('security: SSE stream ends when membership is revoked and is capped per user', async () => {
  await resetDb();
  const { tenantId, adminToken, userToken, userId } = await makeTenant('read_only_manager');
  const open = await fetch(`${baseUrl}/v1/tenants/${tenantId}/fleet/stream`, {
    headers: { authorization: `Bearer ${userToken}` }
  });
  assert.equal(open.status, 200);
  const reader = open.body?.getReader();
  assert.ok(reader);
  await reader.read(); // first snapshot
  await pool.query('DELETE FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2', [tenantId, userId]);
  // The next tick re-checks membership and closes the stream.
  let text = '';
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    text += new TextDecoder().decode(next.value);
  }
  assert.ok(text.includes('event: end'));
  assert.ok(text.includes('forbidden'));

  // Per-user cap: the sixth concurrent stream is refused.
  const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
  for (let i = 0; i < 5; i += 1) {
    const r = await fetch(`${baseUrl}/v1/tenants/${tenantId}/fleet/stream`, {
      headers: { authorization: `Bearer ${adminToken}` }
    });
    assert.equal(r.status, 200);
    const rr = r.body!.getReader();
    await rr.read();
    readers.push(rr);
  }
  const sixth = await fetch(`${baseUrl}/v1/tenants/${tenantId}/fleet/stream`, {
    headers: { authorization: `Bearer ${adminToken}` }
  });
  assert.equal(sixth.status, 429);
  await sixth.text().catch(() => undefined);
  for (const r of readers) await r.cancel();
});

test('shutdown ends live streams with an end event', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const fresh = createApp(pool, { jwtSecret: JWT_SECRET });
  const freshServer = await new Promise<ReturnType<typeof fresh.listen>>((resolve) => {
    const srv = fresh.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const address = freshServer.address();
  assert.ok(address && typeof address === 'object');
  try {
    const open = await fetch(`http://127.0.0.1:${address.port}/v1/tenants/${tenantId}/fleet/stream`, {
      headers: { authorization: `Bearer ${adminToken}` }
    });
    assert.equal(open.status, 200);
    const reader = open.body!.getReader();
    await reader.read(); // first snapshot
    await (fresh.get('drain') as () => Promise<void>)();
    let text = '';
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      text += new TextDecoder().decode(next.value);
    }
    assert.ok(text.includes('event: end'));
    assert.ok(text.includes('server_shutdown'));
  } finally {
    await new Promise<void>((resolve) => freshServer.close(() => resolve()));
  }
});

test('shutdown lets a request in flight finish, then closes everything in order', async () => {
  const { createServer } = await import('node:http');
  const { shutdown } = await import('./shutdown.js');
  const srv = createServer((_req, res) => {
    setTimeout(() => res.end('done'), 200);
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const address = srv.address();
  assert.ok(address && typeof address === 'object');
  const inFlight = fetch(`http://127.0.0.1:${address.port}/`).then((r) => r.text());
  await new Promise((resolve) => setTimeout(resolve, 50));
  const order: string[] = [];
  const clean = await shutdown(
    {
      server: srv,
      drainApp: async () => void order.push('app'),
      drainDispatcher: async () => void order.push('dispatcher'),
      closeConnections: async () => void order.push('connections'),
      flush: async () => void order.push('flush'),
      log: () => undefined
    },
    2000
  );
  assert.equal(clean, true);
  assert.equal(await inFlight, 'done');
  assert.deepEqual(order.slice(-2), ['connections', 'flush']);
  assert.equal(srv.listening, false);
});

test('shutdown gives up on a hung request after the timeout and reports it', async () => {
  const { createServer } = await import('node:http');
  const { shutdown } = await import('./shutdown.js');
  const srv = createServer(() => undefined); // never answers
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const address = srv.address();
  assert.ok(address && typeof address === 'object');
  const hung = fetch(`http://127.0.0.1:${address.port}/`).catch((error: unknown) => error);
  await new Promise((resolve) => setTimeout(resolve, 50));
  let closedConnections = false;
  const started = Date.now();
  const clean = await shutdown(
    {
      server: srv,
      drainApp: async () => undefined,
      drainDispatcher: async () => undefined,
      closeConnections: async () => void (closedConnections = true),
      flush: async () => undefined,
      log: () => undefined
    },
    300
  );
  assert.equal(clean, false);
  assert.ok(Date.now() - started < 2000);
  assert.equal(closedConnections, true);
  assert.ok((await hung) instanceof Error, 'the hung request is cut off');
});

test('the first shutdown signal stops cleanly, a second exits at once', async () => {
  const { onShutdownSignal } = await import('./shutdown.js');
  const exits: number[] = [];
  let release: (clean: boolean) => void = () => undefined;
  onShutdownSignal(
    () => new Promise<boolean>((resolve) => (release = resolve)),
    (code) => exits.push(code),
    ['SIGUSR2']
  );
  process.emit('SIGUSR2', 'SIGUSR2');
  assert.deepEqual(exits, []);
  process.emit('SIGUSR2', 'SIGUSR2');
  assert.deepEqual(exits, [1]);
  release(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(exits, [1, 0]);
  process.removeAllListeners('SIGUSR2');
});

test('security: telemetry rejects future-dated samples and inconsistent units', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const hostId = randomUUID();
  const enrollment = await req('POST', '/v1/admin/enrollments', { tenantId, hostId }, adminToken);
  const enrolled = await req('POST', '/v1/agents/enroll', {
    enrollmentToken: enrollment.json.enrollmentToken,
    hostId
  });
  assert.equal(enrolled.status, 201);
  const credential = enrolled.json.credential as string;
  const send = (metrics: unknown[]) =>
    req('POST', '/v1/telemetry', { hostId, agentVersion: '0.1.0', sequence: 1, batchId: randomUUID(), metrics }, credential);

  const future = await send([
    { name: 'temperature_c', value: 99, unit: 'celsius', observedAt: new Date(Date.now() + 365 * 86400_000).toISOString() }
  ]);
  assert.equal(future.status, 400);
  const wrongUnit = await send([
    { name: 'temperature_c', value: 50, unit: 'percent', observedAt: new Date().toISOString() }
  ]);
  assert.equal(wrongUnit.status, 400);
  const outOfRange = await send([
    { name: 'cpu_percent', value: 1e9, unit: 'percent', observedAt: new Date().toISOString() }
  ]);
  assert.equal(outOfRange.status, 400);
  const ok = await send([{ name: 'cpu_percent', value: 10, unit: 'percent', observedAt: new Date().toISOString() }]);
  assert.equal(ok.status, 202);
});

// Every route, fed malformed ids, bodies and query strings, must answer
// with a client error and never a 5xx (a 500 here means an input reached
// the database or code unvalidated). Seeded, so a failure reproduces.
const ROUTES: [string, string][] = [
  ['POST', '/v1/auth/register'], ['POST', '/v1/auth/login'], ['POST', '/v1/auth/refresh'], ['POST', '/v1/auth/logout'],
  ['GET', '/v1/me'], ['POST', '/v1/admin/users'], ['POST', '/v1/admin/enrollments'], ['POST', '/v1/agents/enroll'],
  ['POST', '/v1/admin/agents/:hostId/rotate'], ['POST', '/v1/admin/agents/:hostId/revoke'],
  ['GET', '/v1/tenants/:tenantId/hosts'], ['GET', '/v1/tenants/:tenantId/fleet'], ['GET', '/v1/tenants/:tenantId/fleet/export'],
  ['GET', '/v1/tenants/:tenantId/hosts/:hostId'], ['GET', '/v1/tenants/:tenantId/hosts/:hostId/history'],
  ['GET', '/v1/tenants/:tenantId/policies'], ['POST', '/v1/tenants/:tenantId/policies'],
  ['PATCH', '/v1/tenants/:tenantId/policies/:policyId'], ['POST', '/v1/tenants/:tenantId/evaluate'],
  ['GET', '/v1/tenants/:tenantId/incidents'], ['GET', '/v1/tenants/:tenantId/incidents/:incidentId'],
  ['POST', '/v1/tenants/:tenantId/incidents/:incidentId/acknowledge'], ['POST', '/v1/tenants/:tenantId/incidents/:incidentId/assign'],
  ['POST', '/v1/tenants/:tenantId/incidents/:incidentId/notes'], ['POST', '/v1/tenants/:tenantId/incidents/:incidentId/severity'],
  ['POST', '/v1/tenants/:tenantId/incidents/:incidentId/resolve'], ['GET', '/v1/tenants/:tenantId/members'],
  ['GET', '/v1/tenants/:tenantId/audit'], ['POST', '/v1/tenants/:tenantId/webpush-subscriptions'],
  ['DELETE', '/v1/tenants/:tenantId/webpush-subscriptions/:subscriptionId'], ['GET', '/v1/tenants/:tenantId/notifications'],
  ['GET', '/v1/tenants/:tenantId/retention'], ['PUT', '/v1/tenants/:tenantId/retention'],
  ['POST', '/v1/tenants/:tenantId/retention/dry-run'], ['GET', '/metrics'], ['POST', '/v1/telemetry']
];

/** A small seeded PRNG (mulberry32), so generated cases are the same on every run. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function junkValue(rand: () => number, depth = 0): unknown {
  const pick = Math.floor(rand() * (depth > 2 ? 7 : 9));
  switch (pick) {
    case 0: return null;
    case 1: return rand() < 0.5;
    case 2: return [0, -1, 1e308, -1e308, 0.5, 2 ** 53, Number.MAX_SAFE_INTEGER][Math.floor(rand() * 7)];
    case 3: return ['', ' ', 'x'.repeat(5000), '00000000-0000-0000-0000-000000000000', "'; DROP TABLE users; --", 'NaN', '\u0000'][Math.floor(rand() * 7)];
    case 4: return randomUUID();
    case 5: return new Date(rand() * 4e12).toISOString();
    case 6: return 'not-a-uuid';
    case 7: return Array.from({ length: Math.floor(rand() * 4) }, () => junkValue(rand, depth + 1));
    default: {
      const keys = ['email', 'password', 'tenantId', 'hostId', 'name', 'metric', 'warningThreshold', 'criticalThreshold',
        'sustainedSeconds', 'hysteresis', 'enabled', 'userId', 'body', 'severity', 'telemetryDays', 'metrics', 'batchId',
        'sequence', 'refreshToken', 'enrollmentToken', 'endpoint', 'keys', 'role', 'value', 'observedAt'];
      const out: Record<string, unknown> = {};
      for (let i = Math.floor(rand() * 5); i > 0; i -= 1) out[keys[Math.floor(rand() * keys.length)]] = junkValue(rand, depth + 1);
      return out;
    }
  }
}

test('robustness: malformed ids, bodies and queries never cause a server error', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const fresh = createApp(pool, { jwtSecret: JWT_SECRET });
  const freshServer = await new Promise<ReturnType<typeof fresh.listen>>((resolve) => {
    const srv = fresh.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const address = freshServer.address();
  assert.ok(address && typeof address === 'object');
  const rand = seededRandom(20261217);
  const failures: string[] = [];
  const send = async (method: string, path: string, body: string | undefined, label: string): Promise<number> => {
    const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
      body: method === 'GET' || method === 'DELETE' ? undefined : body
    });
    await res.text();
    if (res.status >= 500) failures.push(`${method} ${path} ${label} -> ${res.status}`);
    return res.status;
  };
  try {
    for (const [method, template] of ROUTES) {
      // Ids that are not UUIDs, in every position.
      const badIds = template.replace(/:[a-zA-Z]+/g, 'not-a-uuid');
      if (badIds !== template) {
        const status = await send(method, badIds, '{}', 'bad ids');
        assert.ok([400, 401, 403, 404].includes(status), `${method} ${badIds} answered ${status}`);
      }
      // A real tenant, unknown other ids, and generated bodies and queries.
      const path = template.replace(':tenantId', tenantId).replace(/:[a-zA-Z]+/g, () => randomUUID());
      await send(method, path, '{', 'truncated JSON');
      for (let i = 0; i < 12; i += 1) {
        const query = new URLSearchParams();
        for (const key of ['limit', 'from', 'to', 'metric', 'status', 'before', 'cursor']) {
          if (rand() < 0.4) query.set(key, String(junkValue(rand, 3)));
        }
        const qs = query.toString();
        await send(method, qs ? `${path}?${qs}` : path, JSON.stringify(junkValue(rand)), `case ${i}`);
      }
    }
  } finally {
    freshServer.closeAllConnections();
    await new Promise<void>((resolve) => freshServer.close(() => resolve()));
  }
  assert.deepEqual(failures, []);
});

test('property: a generated telemetry batch is stored whole exactly when every sample is valid', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const hostId = randomUUID();
  const enrollment = await req('POST', '/v1/admin/enrollments', { tenantId, hostId }, adminToken);
  const enrolled = await req('POST', '/v1/agents/enroll', { enrollmentToken: enrollment.json.enrollmentToken, hostId });
  assert.equal(enrolled.status, 201);
  const credential = enrolled.json.credential as string;
  const rules = {
    temperature_c: { unit: 'celsius', min: -100, max: 250 },
    cpu_percent: { unit: 'percent', min: 0, max: 100 },
    memory_percent: { unit: 'percent', min: 0, max: 100 }
  } as const;
  const names = Object.keys(rules) as (keyof typeof rules)[];
  const rand = seededRandom(17122026);
  const between = (lo: number, hi: number) => lo + rand() * (hi - lo);
  // One way to break a sample, each of which the API must refuse.
  const breakers: ((s: Record<string, unknown>) => void)[] = [
    (s) => void (s.unit = s.unit === 'celsius' ? 'percent' : 'celsius'),
    (s) => void (s.value = rules[s.name as keyof typeof rules].max + 1 + rand() * 1000),
    (s) => void (s.value = rules[s.name as keyof typeof rules].min - 1 - rand() * 1000),
    (s) => void (s.value = String(s.value)),
    (s) => void (s.observedAt = new Date(Date.now() + 3600_000).toISOString()),
    (s) => void (s.observedAt = new Date(Date.now() - 30 * 86400_000).toISOString()),
    (s) => void (s.observedAt = 'yesterday'),
    (s) => void (s.name = 'disk_percent'),
    (s) => void delete s.value
  ];
  let sequence = 0;
  for (let round = 0; round < 40; round += 1) {
    const metrics = Array.from({ length: 1 + Math.floor(rand() * 5) }, () => {
      const name = names[Math.floor(rand() * names.length)];
      return {
        name,
        value: between(rules[name].min, rules[name].max),
        unit: rules[name].unit,
        observedAt: new Date(Date.now() - rand() * 6 * 86400_000).toISOString()
      } as Record<string, unknown>;
    });
    const broken = rand() < 0.5;
    if (broken) breakers[Math.floor(rand() * breakers.length)](metrics[Math.floor(rand() * metrics.length)]);
    const batchId = randomUUID();
    sequence += 1;
    const res = await req('POST', '/v1/telemetry', { hostId, agentVersion: '0.1.0', sequence, batchId, metrics }, credential);
    const stored = (await pool.query('SELECT count(*)::int AS n FROM metric_samples WHERE batch_id = $1', [batchId])).rows[0].n;
    if (broken) {
      assert.equal(res.status, 400, `round ${round}: a broken batch must be refused, got ${res.status}`);
      assert.equal(stored, 0, `round ${round}: nothing of a refused batch is stored`);
    } else {
      assert.equal(res.status, 202, `round ${round}: a valid batch must be accepted, got ${res.status} ${res.text}`);
      assert.equal(stored, metrics.length, `round ${round}: every sample is stored once`);
      // Sending it again stores nothing more.
      const again = await req('POST', '/v1/telemetry', { hostId, agentVersion: '0.1.0', sequence, batchId, metrics }, credential);
      assert.equal(again.status, 202);
      const after = (await pool.query('SELECT count(*)::int AS n FROM metric_samples WHERE batch_id = $1', [batchId])).rows[0].n;
      assert.equal(after, metrics.length);
    }
  }
});

test('security: a tenant cannot enroll or overwrite another tenant\'s host', async () => {
  await resetDb();
  const a = await makeTenant();
  const b = await makeTenant();
  const victimHost = await insertHost(b.tenantId, 60_000);
  await pool.query(
    `INSERT INTO agent_credentials (tenant_id, host_id, credential_hash) VALUES ($1, $2, $3)`,
    [b.tenantId, victimHost, 'victim-credential-hash']
  );

  // Creating an enrollment for another tenant's host id is refused.
  const created = await req('POST', '/v1/admin/enrollments', { tenantId: a.tenantId, hostId: victimHost }, a.adminToken);
  assert.equal(created.status, 409);

  // A token planted for that host id (bypassing the API) still cannot be used.
  const planted = 'planted-enrollment-token';
  await pool.query(
    `INSERT INTO enrollment_tokens (tenant_id, host_id, token_hash, expires_at)
     VALUES ($1, $2, encode(sha256($3::bytea), 'hex'), now() + interval '10 minutes')`,
    [a.tenantId, victimHost, planted]
  );
  const enrolled = await req('POST', '/v1/agents/enroll', { enrollmentToken: planted, hostId: victimHost });
  assert.equal(enrolled.status, 403);

  // The victim's credential and host are untouched.
  const cred = await pool.query('SELECT revoked_at FROM agent_credentials WHERE host_id = $1', [victimHost]);
  assert.equal(cred.rows[0].revoked_at, null);
  const host = await pool.query('SELECT tenant_id FROM hosts WHERE id = $1', [victimHost]);
  assert.equal(host.rows[0].tenant_id, b.tenantId);
});

test('security: an admin cannot attach an existing account from another tenant', async () => {
  await resetDb();
  const a = await makeTenant();
  const b = await makeTenant();
  const victim = await pool.query('SELECT email FROM users WHERE id = $1', [b.userId]);
  const attach = await req(
    'POST',
    '/v1/admin/users',
    { tenantId: a.tenantId, email: victim.rows[0].email, password: 'whatever-password', role: 'tenant_admin' },
    a.adminToken
  );
  assert.equal(attach.status, 409);
  const memberships = await pool.query('SELECT tenant_id FROM tenant_memberships WHERE user_id = $1', [b.userId]);
  assert.deepEqual(memberships.rows.map((r) => r.tenant_id), [b.tenantId]);

  // Changing the role of an existing member of the same tenant still works.
  const sameTenant = await pool.query('SELECT email FROM users WHERE id = $1', [a.userId]);
  const update = await req(
    'POST',
    '/v1/admin/users',
    { tenantId: a.tenantId, email: sameTenant.rows[0].email, password: 'ignored-password', role: 'read_only_manager' },
    a.adminToken
  );
  assert.equal(update.status, 201);
});

test('security: telemetry is rate-limited per agent credential, not per address', async () => {
  await resetDb();
  const { tenantId, adminToken } = await makeTenant();
  const previous = process.env.TELEMETRY_RATE_LIMIT_PER_MINUTE;
  process.env.TELEMETRY_RATE_LIMIT_PER_MINUTE = '3';
  const fresh = createApp(pool, { jwtSecret: JWT_SECRET });
  if (previous === undefined) delete process.env.TELEMETRY_RATE_LIMIT_PER_MINUTE;
  else process.env.TELEMETRY_RATE_LIMIT_PER_MINUTE = previous;
  const freshServer = await new Promise<ReturnType<typeof fresh.listen>>((resolve) => {
    const srv = fresh.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const address = freshServer.address();
  assert.ok(address && typeof address === 'object');
  const enrol = async () => {
    const hostId = randomUUID();
    const enrollment = await req('POST', '/v1/admin/enrollments', { tenantId, hostId }, adminToken);
    const enrolled = await req('POST', '/v1/agents/enroll', { enrollmentToken: enrollment.json.enrollmentToken, hostId });
    return { hostId, credential: enrolled.json.credential as string };
  };
  const send = async (agent: { hostId: string; credential: string }) => {
    const res = await fetch(`http://127.0.0.1:${address.port}/v1/telemetry`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${agent.credential}` },
      body: JSON.stringify({
        hostId: agent.hostId,
        agentVersion: '0.1.0',
        sequence: 1,
        batchId: randomUUID(),
        metrics: [{ name: 'cpu_percent', value: 5, unit: 'percent', observedAt: new Date().toISOString() }]
      })
    });
    await res.text();
    return res.status;
  };
  try {
    const first = await enrol();
    const second = await enrol();
    assert.deepEqual([await send(first), await send(first), await send(first), await send(first)], [202, 202, 202, 429]);
    // Same address, other credential: its own budget.
    assert.equal(await send(second), 202);
    // Requests without a bearer are refused as before and use no budget.
    const anonymous = await fetch(`http://127.0.0.1:${address.port}/v1/telemetry`, { method: 'POST' });
    assert.equal(anonymous.status, 401);
    await anonymous.text();
  } finally {
    await new Promise<void>((resolve) => freshServer.close(() => resolve()));
  }
});

test('security: active refresh tokens per user are bounded', async () => {
  await resetDb();
  const { adminId } = await makeTenant();
  const email = (await pool.query('SELECT email FROM users WHERE id = $1', [adminId])).rows[0].email as string;
  // A fresh app instance, so the shared login rate limiter of the other
  // tests does not interfere.
  const fresh = createApp(pool, { jwtSecret: JWT_SECRET });
  const freshServer = await new Promise<ReturnType<typeof fresh.listen>>((resolve) => {
    const srv = fresh.listen(0, '127.0.0.1', () => resolve(srv));
  });
  const address = freshServer.address();
  assert.ok(address && typeof address === 'object');
  try {
    for (let i = 0; i < 15; i += 1) {
      const login: globalThis.Response = await fetch(`http://127.0.0.1:${address.port}/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password: 'password-one' })
      });
      assert.equal(login.status, 200);
      await login.text();
    }
  } finally {
    await new Promise<void>((resolve) => freshServer.close(() => resolve()));
  }
  const active = await pool.query(
    'SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL',
    [adminId]
  );
  assert.ok(active.rows[0].n <= 10, `active refresh tokens = ${active.rows[0].n}`);
  const total = await pool.query('SELECT count(*)::int AS n FROM refresh_tokens WHERE user_id = $1', [adminId]);
  assert.ok(total.rows[0].n <= 11, `stored refresh tokens = ${total.rows[0].n}`);
});
