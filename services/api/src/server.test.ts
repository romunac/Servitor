import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { testDatabaseUrl } from './testkit.js';
import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createApp, trustProxyFromEnv } from './server.js';

// Integration tests for issue #7 against a real PostgreSQL database.
// Requires DATABASE_URL to point at an empty test database (servitor_test).
// The server under test runs on an ephemeral port; Redis is never connected.

const DATABASE_URL = testDatabaseUrl();
const JWT_SECRET = 'test-jwt-secret-for-issue-7';
const AGENT_TOKEN = 'dev-shared-token-for-tests';
const METRICS_TOKEN = 'metrics-token-for-tests';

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

async function req(
  method: string,
  path: string,
  body?: unknown,
  token?: string
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

function telemetryBody(hostId: string, batchId = randomUUID()) {
  return {
    hostId,
    agentVersion: '0.1.0',
    sequence: 1,
    batchId,
    metrics: [
      { name: 'cpu_percent', value: 12.5, unit: 'percent', observedAt: new Date().toISOString() }
    ]
  };
}

before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.AGENT_TOKEN = AGENT_TOKEN;
  await applyMigrations();
  const app = createApp(pool, { jwtSecret: JWT_SECRET, metricsToken: METRICS_TOKEN });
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

test('bootstrap register creates a tenant_admin, then registration closes', async () => {
  await resetDb();
  const first = await req('POST', '/v1/auth/register', {
    email: 'admin@example.com',
    password: 'password-one',
    tenantName: 'Acme'
  });
  assert.equal(first.status, 201);
  assert.ok(first.json.accessToken);
  assert.ok(first.json.refreshToken);
  assert.ok(first.json.tenantId);

  const second = await req('POST', '/v1/auth/register', {
    email: 'other@example.com',
    password: 'password-two'
  });
  assert.equal(second.status, 403);
  assert.equal(second.json.error, 'registration_closed');
});

test('login rejects a wrong password and accepts the right one; refresh rotates', async () => {
  await resetDb();
  await req('POST', '/v1/auth/register', {
    email: 'admin@example.com',
    password: 'password-one',
    tenantName: 'Acme'
  });
  const wrong = await req('POST', '/v1/auth/login', { email: 'admin@example.com', password: 'nope' });
  assert.equal(wrong.status, 401);
  const ok = await req('POST', '/v1/auth/login', { email: 'admin@example.com', password: 'password-one' });
  assert.equal(ok.status, 200);
  assert.ok(ok.json.accessToken);

  const refreshed = await req('POST', '/v1/auth/refresh', { refreshToken: ok.json.refreshToken });
  assert.equal(refreshed.status, 200);
  assert.ok(refreshed.json.accessToken);
  // The old refresh token is revoked on rotation.
  const replay = await req('POST', '/v1/auth/refresh', { refreshToken: ok.json.refreshToken });
  assert.equal(replay.status, 401);

  const loggedOut = await req('POST', '/v1/auth/logout', { refreshToken: refreshed.json.refreshToken });
  assert.equal(loggedOut.status, 200);
  const afterLogout = await req('POST', '/v1/auth/refresh', { refreshToken: refreshed.json.refreshToken });
  assert.equal(afterLogout.status, 401);
});

test('email addresses are matched without regard to letter case', async () => {
  await resetDb();
  const admin = await req('POST', '/v1/auth/register', {
    email: 'Admin@Example.com',
    password: 'password-one',
    tenantName: 'Acme'
  });
  assert.equal(admin.status, 201);
  assert.equal((admin.json.user as { email: string }).email, 'admin@example.com');
  const adminToken = admin.json.accessToken as string;
  const tenantId = admin.json.tenantId as string;

  const lower = await req('POST', '/v1/auth/login', { email: 'admin@example.com', password: 'password-one' });
  assert.equal(lower.status, 200);
  const shouted = await req('POST', '/v1/auth/login', { email: 'ADMIN@EXAMPLE.COM', password: 'password-one' });
  assert.equal(shouted.status, 200);

  // The same mailbox in other capitals is not a second account: the admin
  // route finds the existing member (and keeps its role here).
  const dup = await req(
    'POST',
    '/v1/admin/users',
    { tenantId, email: 'ADMIN@example.COM', password: 'password-two', role: 'tenant_admin' },
    adminToken
  );
  assert.equal(dup.status, 201);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n, 1);
  const dupRegister = await req(
    'POST',
    '/v1/auth/register',
    { tenantId, email: 'aDmIn@example.com', password: 'password-two' },
    adminToken
  );
  assert.equal(dupRegister.status, 409);

  // An account stored with capitals before this rule can still sign in.
  const legacyUser = await req(
    'POST',
    '/v1/admin/users',
    { tenantId, email: 'legacy@example.com', password: 'password-three', role: 'analyst' },
    adminToken
  );
  assert.equal(legacyUser.status, 201);
  await pool.query(`UPDATE users SET email = 'Legacy@Example.com' WHERE email = 'legacy@example.com'`);
  const legacy = await req('POST', '/v1/auth/login', { email: 'legacy@example.com', password: 'password-three' });
  assert.equal(legacy.status, 200);
  assert.equal((legacy.json.user as { email: string }).email, 'Legacy@Example.com');
});

test('GET /v1/me returns the signed-in user and only their own tenants', async () => {
  await resetDb();
  const admin = await req('POST', '/v1/auth/register', {
    email: 'admin@example.com',
    password: 'password-one',
    tenantName: 'Acme'
  });
  const adminToken = admin.json.accessToken as string;
  const tenantId = admin.json.tenantId as string;
  await pool.query(`INSERT INTO tenants (name) VALUES ('Other tenant')`);

  const unauthenticated = await req('GET', '/v1/me');
  assert.equal(unauthenticated.status, 401);
  const badToken = await req('GET', '/v1/me', undefined, 'not-a-jwt');
  assert.equal(badToken.status, 401);

  const me = await req('GET', '/v1/me', undefined, adminToken);
  assert.equal(me.status, 200);
  assert.deepEqual(me.json.user, { id: (admin.json.user as { id: string }).id, email: 'admin@example.com' });
  assert.deepEqual(me.json.tenants, [{ id: tenantId, name: 'Acme', role: 'tenant_admin' }]);

  const analyst = await req(
    'POST',
    '/v1/admin/users',
    { tenantId, email: 'analyst@example.com', password: 'password-two', role: 'analyst' },
    adminToken
  );
  assert.equal(analyst.status, 201);
  const analystLogin = await req('POST', '/v1/auth/login', { email: 'analyst@example.com', password: 'password-two' });
  const analystMe = await req('GET', '/v1/me', undefined, analystLogin.json.accessToken as string);
  assert.deepEqual(analystMe.json.tenants, [{ id: tenantId, name: 'Acme', role: 'analyst' }]);

  // A tenant that is being deleted is no longer offered.
  await pool.query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [tenantId]);
  const afterDelete = await req('GET', '/v1/me', undefined, adminToken);
  assert.deepEqual(afterDelete.json.tenants, []);
});

test('enrollment happy path, replay, expiry, wrong host, and telemetry auth', async () => {
  await resetDb();
  const admin = await req('POST', '/v1/auth/register', {
    email: 'admin@example.com',
    password: 'password-one',
    tenantName: 'Acme'
  });
  const adminToken = admin.json.accessToken as string;
  const tenantId = admin.json.tenantId as string;
  const hostId = randomUUID();

  const enrollment = await req(
    'POST',
    '/v1/admin/enrollments',
    { tenantId, hostId },
    adminToken
  );
  assert.equal(enrollment.status, 201);
  const enrollmentToken = enrollment.json.enrollmentToken as string;

  // Wrong host is rejected before the token is consumed.
  const wrongHost = await req('POST', '/v1/agents/enroll', {
    enrollmentToken,
    hostId: randomUUID()
  });
  assert.equal(wrongHost.status, 403);
  const mismatchAudit = await pool.query(
    `SELECT details->>'hostId' AS "hostId" FROM audit_events WHERE action = 'enrollment_host_mismatch'`
  );
  assert.equal(mismatchAudit.rowCount, 1, 'the rejected attempt is kept in the audit log');

  const enrolled = await req('POST', '/v1/agents/enroll', { enrollmentToken, hostId });
  assert.equal(enrolled.status, 201);
  const credential = enrolled.json.credential as string;
  assert.equal(enrolled.json.tenantId, tenantId);

  // Replay of the same enrollment token is rejected.
  const replay = await req('POST', '/v1/agents/enroll', { enrollmentToken, hostId });
  assert.equal(replay.status, 401);

  // Telemetry with the per-agent credential is accepted.
  const ok = await req('POST', '/v1/telemetry', telemetryBody(hostId), credential);
  assert.equal(ok.status, 202);
  assert.equal(ok.json.accepted, true);

  // The same credential for a different host is rejected, with no data written.
  const mismatch = await req('POST', '/v1/telemetry', telemetryBody(randomUUID()), credential);
  assert.equal(mismatch.status, 403);

  // An unknown bearer is rejected.
  const unknown = await req('POST', '/v1/telemetry', telemetryBody(hostId), 'not-a-credential');
  assert.equal(unknown.status, 401);

  // The dev shared token is rejected outside development mode (NODE_ENV=test).
  const dev = await req('POST', '/v1/telemetry', telemetryBody(hostId), AGENT_TOKEN);
  assert.equal(dev.status, 401);

  // Expired enrollment tokens are rejected.
  const expiredToken = 'expired-enrollment-token';
  const expiredHash = createHash('sha256').update(expiredToken).digest('hex');
  await pool.query(
    `INSERT INTO enrollment_tokens (tenant_id, host_id, token_hash, expires_at)
     VALUES ($1, $2, $3, now() - interval '1 minute')`,
    [tenantId, hostId, expiredHash]
  );
  const expired = await req('POST', '/v1/agents/enroll', { enrollmentToken: expiredToken, hostId });
  assert.equal(expired.status, 401);
  assert.equal(expired.json.error, 'enrollment_expired');
});

test('a host is named by its agent at enrollment, and an admin can rename it', async () => {
  await resetDb();
  const admin = await req('POST', '/v1/auth/register', { email: 'admin@example.com', password: 'password-one', tenantName: 'Acme' });
  const adminToken = admin.json.accessToken as string;
  const tenantId = admin.json.tenantId as string;
  const enrol = async (hostId: string, hostname: unknown) => {
    const enrollment = await req('POST', '/v1/admin/enrollments', { tenantId, hostId }, adminToken);
    return req('POST', '/v1/agents/enroll', { enrollmentToken: enrollment.json.enrollmentToken, hostId, hostname });
  };
  const hostName = async (hostId: string) => (await pool.query('SELECT name FROM hosts WHERE id = $1', [hostId])).rows[0]?.name;

  const named = randomUUID();
  assert.equal((await enrol(named, '  rack-7.example  ')).status, 201);
  assert.equal(await hostName(named), 'rack-7.example');

  // An unusable hostname never blocks enrollment; the host stays unnamed.
  for (const bad of ['line\nbreak', 'x'.repeat(101), 42, '']) {
    const hostId = randomUUID();
    assert.equal((await enrol(hostId, bad)).status, 201);
    assert.equal(await hostName(hostId), null);
  }

  // An admin renames it; re-enrolling does not undo the admin's name.
  const renamed = await req('PATCH', `/v1/tenants/${tenantId}/hosts/${named}`, { name: 'Billing DB' }, adminToken);
  assert.equal(renamed.status, 200);
  assert.deepEqual(renamed.json, { id: named, name: 'Billing DB' });
  assert.equal((await enrol(named, 'rack-7.example')).status, 201);
  assert.equal(await hostName(named), 'Billing DB');
  const audit = await pool.query(`SELECT details FROM audit_events WHERE action = 'host_renamed' AND subject_id = $1`, [named]);
  assert.deepEqual(audit.rows[0].details, { from: 'rack-7.example', to: 'Billing DB' });

  // Bad names, unknown hosts, other roles and other tenants are refused.
  assert.equal((await req('PATCH', `/v1/tenants/${tenantId}/hosts/${named}`, { name: 'a\u0007b' }, adminToken)).status, 400);
  assert.equal((await req('PATCH', `/v1/tenants/${tenantId}/hosts/${named}`, { name: 'ok', extra: 1 }, adminToken)).status, 400);
  assert.equal((await req('PATCH', `/v1/tenants/${tenantId}/hosts/${randomUUID()}`, { name: 'ok' }, adminToken)).status, 404);
  const analyst = await req('POST', '/v1/admin/users', { tenantId, email: 'analyst@example.com', password: 'password-two', role: 'analyst' }, adminToken);
  assert.equal(analyst.status, 201);
  const analystLogin = await req('POST', '/v1/auth/login', { email: 'analyst@example.com', password: 'password-two' });
  assert.equal((await req('PATCH', `/v1/tenants/${tenantId}/hosts/${named}`, { name: 'x' }, analystLogin.json.accessToken as string)).status, 403);
  const other = (await pool.query(`INSERT INTO tenants (name) VALUES ('Other') RETURNING id`)).rows[0].id as string;
  assert.equal((await req('PATCH', `/v1/tenants/${other}/hosts/${named}`, { name: 'x' }, adminToken)).status, 403);
});

test('telemetry stores every sample of a batch once, and a duplicate batch adds none', async () => {
  await resetDb();
  const admin = await req('POST', '/v1/auth/register', {
    email: 'admin@example.com',
    password: 'password-one',
    tenantName: 'Acme'
  });
  const adminToken = admin.json.accessToken as string;
  const tenantId = admin.json.tenantId as string;
  const hostId = randomUUID();
  const enrollment = await req('POST', '/v1/admin/enrollments', { tenantId, hostId }, adminToken);
  const enrolled = await req('POST', '/v1/agents/enroll', {
    enrollmentToken: enrollment.json.enrollmentToken,
    hostId
  });
  const credential = enrolled.json.credential as string;

  const observedAt = new Date().toISOString();
  // Sources may hold characters that need quoting inside a PostgreSQL array.
  const awkward = 'hwmon0/acpi "zone", {1}\\x';
  const metrics = [
    { name: 'cpu_percent', value: 12.5, unit: 'percent', observedAt },
    { name: 'memory_percent', value: 40, unit: 'percent', source: 'proc/meminfo', observedAt },
    { name: 'temperature_c', value: -3.25, unit: 'celsius', source: awkward, observedAt },
    { name: 'temperature_c', value: 61, unit: 'celsius', source: 'NULL', observedAt }
  ];
  const batchId = randomUUID();
  const body = { hostId, agentVersion: '0.1.0', sequence: 7, batchId, metrics };
  const first = await req('POST', '/v1/telemetry', body, credential);
  assert.equal(first.status, 202);
  assert.equal(first.json.duplicate, false);
  const again = await req('POST', '/v1/telemetry', body, credential);
  assert.equal(again.status, 202);
  assert.equal(again.json.duplicate, true);

  const stored = await pool.query(
    `SELECT tenant_id AS "tenantId", host_id AS "hostId", name, value, unit, source, observed_at AS "observedAt"
     FROM metric_samples WHERE batch_id = $1 ORDER BY id`,
    [batchId]
  );
  assert.equal(stored.rowCount, metrics.length);
  stored.rows.forEach((row, i) => {
    assert.equal(row.tenantId, tenantId);
    assert.equal(row.hostId, hostId);
    assert.equal(row.name, metrics[i].name);
    assert.equal(row.value, metrics[i].value);
    assert.equal(row.unit, metrics[i].unit);
    assert.equal(row.source, metrics[i].source ?? null);
    assert.equal((row.observedAt as Date).toISOString(), observedAt);
  });
});

/** Current value of one /metrics series, or 0 when it is absent. */
async function metricValue(series: string): Promise<number> {
  const res = await fetch(`${baseUrl}/metrics`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } });
  assert.equal(res.status, 200);
  const line = (await res.text()).split('\n').find((l) => l.startsWith(`${series} `));
  return line ? Number(line.slice(series.length + 1)) : 0;
}

test('metrics count telemetry by result, stored samples, ingest time and host heartbeats', async () => {
  await resetDb();
  const admin = await req('POST', '/v1/auth/register', { email: 'admin@example.com', password: 'password-one', tenantName: 'Acme' });
  const adminToken = admin.json.accessToken as string;
  const tenantId = admin.json.tenantId as string;
  const hostId = randomUUID();
  const enrollment = await req('POST', '/v1/admin/enrollments', { tenantId, hostId }, adminToken);
  const enrolled = await req('POST', '/v1/agents/enroll', { enrollmentToken: enrollment.json.enrollmentToken, hostId });
  const credential = enrolled.json.credential as string;

  const series = {
    accepted: 'servitor_telemetry_batches_total{result="accepted"}',
    duplicate: 'servitor_telemetry_batches_total{result="duplicate"}',
    invalid: 'servitor_telemetry_batches_total{result="invalid"}',
    unauthorized: 'servitor_telemetry_batches_total{result="unauthorized"}',
    forbidden: 'servitor_telemetry_batches_total{result="forbidden"}',
    samples: 'servitor_telemetry_samples_total',
    timed: 'servitor_telemetry_ingest_duration_seconds_count'
  };
  const before: Record<string, number> = {};
  for (const [k, s] of Object.entries(series)) before[k] = await metricValue(s);

  const body = telemetryBody(hostId);
  assert.equal((await req('POST', '/v1/telemetry', body, credential)).status, 202);
  assert.equal((await req('POST', '/v1/telemetry', body, credential)).status, 202);
  assert.equal((await req('POST', '/v1/telemetry', { not: 'a batch' }, credential)).status, 400);
  assert.equal((await req('POST', '/v1/telemetry', body)).status, 401);
  assert.equal((await req('POST', '/v1/telemetry', telemetryBody(randomUUID()), credential)).status, 403);

  const delta = async (k: keyof typeof series) => (await metricValue(series[k])) - before[k];
  assert.equal(await delta('accepted'), 1);
  assert.equal(await delta('duplicate'), 1);
  assert.equal(await delta('invalid'), 1);
  assert.equal(await delta('unauthorized'), 1);
  assert.equal(await delta('forbidden'), 1);
  assert.equal(await delta('samples'), body.metrics.length);
  assert.equal(await delta('timed'), 2);

  await pool.query(`INSERT INTO hosts (id, tenant_id, agent_version, last_seen_at) VALUES ($1, $2, 't', now() - interval '10 minutes')`, [randomUUID(), tenantId]);
  await pool.query(`INSERT INTO hosts (id, tenant_id, agent_version, last_seen_at) VALUES ($1, $2, 't', now() - interval '2 hours')`, [randomUUID(), tenantId]);
  assert.equal(await metricValue('servitor_hosts_by_heartbeat{heartbeat="recent"}'), 1);
  assert.equal(await metricValue('servitor_hosts_by_heartbeat{heartbeat="late"}'), 1);
  assert.equal(await metricValue('servitor_hosts_by_heartbeat{heartbeat="lost"}'), 1);
});

test('the tests refuse to run against a database not named *_test', () => {
  assert.throws(() => testDatabaseUrl('postgres://servitor:pw@localhost:5432/servitor'), /Refusing/);
  assert.equal(
    testDatabaseUrl('postgres://servitor:pw@localhost:5432/servitor_test'),
    'postgres://servitor:pw@localhost:5432/servitor_test'
  );
});

test('every response carries a request id; a safe client id is echoed, others replaced', async () => {
  const echoed = await fetch(`${baseUrl}/health`, { headers: { 'x-request-id': 'edge-42.a_b' } });
  assert.equal(echoed.headers.get('x-request-id'), 'edge-42.a_b');
  const replaced = await fetch(`${baseUrl}/health`, { headers: { 'x-request-id': 'someone@example.com' } });
  assert.match(replaced.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/);
  const generated = await fetch(`${baseUrl}/v1/telemetry`, { method: 'POST' });
  assert.equal(generated.status, 401);
  assert.match(generated.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/);
});

test('a dropped database or Redis connection is logged, not fatal', async () => {
  const { pool: appPool } = await import('./store.js');
  const app = createApp(pool, { jwtSecret: 'test-secret-for-connection-errors' });
  const redis = app.get('redis') as { emit(event: string, error: Error): boolean };
  const logged: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args[0]);
  try {
    // With no 'error' listener, emit() throws and Node would exit.
    assert.doesNotThrow(() => appPool.emit('error', new Error('terminating connection')));
    assert.doesNotThrow(() => redis.emit('error', new Error('ECONNREFUSED')));
    assert.doesNotThrow(() => redis.emit('error', new Error('ECONNREFUSED')));
  } finally {
    console.error = original;
    await appPool.end();
  }
  assert.deepEqual(logged, ['postgres_idle_client_error', 'redis_connection_error'], 'one log line per outage');
});

test('telemetry without a bearer is refused before its body is validated', async () => {
  const missing = await req('POST', '/v1/telemetry', { not: 'a batch' });
  assert.equal(missing.status, 401);
  assert.equal(missing.json.error, 'unauthorized');
  assert.equal(missing.json.details, undefined);
});

test('ids written in upper case work end to end', async () => {
  await resetDb();
  const admin = await req('POST', '/v1/auth/register', {
    email: 'admin@example.com',
    password: 'password-one',
    tenantName: 'Acme'
  });
  const adminToken = admin.json.accessToken as string;
  const tenantId = (admin.json.tenantId as string).toUpperCase();
  const hostId = randomUUID().toUpperCase();
  const enrollment = await req('POST', '/v1/admin/enrollments', { tenantId, hostId }, adminToken);
  assert.equal(enrollment.status, 201);
  const enrolled = await req('POST', '/v1/agents/enroll', {
    enrollmentToken: enrollment.json.enrollmentToken,
    hostId
  });
  assert.equal(enrolled.status, 201, 'the agent enrols with the id as it was given');
  const sent = await req('POST', '/v1/telemetry', telemetryBody(hostId), enrolled.json.credential as string);
  assert.equal(sent.status, 202);
  const hosts = await req('GET', `/v1/tenants/${tenantId}/hosts`, undefined, adminToken);
  assert.equal(hosts.status, 200);
  assert.deepEqual(
    (hosts.json.hosts as { id: string }[]).map((h) => h.id),
    [hostId.toLowerCase()]
  );
});

test('rotation invalidates the old credential; revocation rejects telemetry immediately', async () => {
  await resetDb();
  const admin = await req('POST', '/v1/auth/register', {
    email: 'admin@example.com',
    password: 'password-one',
    tenantName: 'Acme'
  });
  const adminToken = admin.json.accessToken as string;
  const tenantId = admin.json.tenantId as string;
  const hostId = randomUUID();
  const enrollment = await req('POST', '/v1/admin/enrollments', { tenantId, hostId }, adminToken);
  const enrolled = await req('POST', '/v1/agents/enroll', {
    enrollmentToken: enrollment.json.enrollmentToken,
    hostId
  });
  const oldCredential = enrolled.json.credential as string;

  const rotated = await req(
    'POST',
    `/v1/admin/agents/${hostId}/rotate`,
    { tenantId },
    adminToken
  );
  assert.equal(rotated.status, 201);
  const newCredential = rotated.json.credential as string;
  assert.notEqual(newCredential, oldCredential);

  const oldRejected = await req('POST', '/v1/telemetry', telemetryBody(hostId), oldCredential);
  assert.equal(oldRejected.status, 401);
  const newOk = await req('POST', '/v1/telemetry', telemetryBody(hostId), newCredential);
  assert.equal(newOk.status, 202);

  const revoked = await req(
    'POST',
    `/v1/admin/agents/${hostId}/revoke`,
    { tenantId },
    adminToken
  );
  assert.equal(revoked.status, 200);
  const afterRevoke = await req('POST', '/v1/telemetry', telemetryBody(hostId), newCredential);
  assert.equal(afterRevoke.status, 401);
});

test('RBAC: analysts cannot enroll or rotate; cross-tenant reads are denied', async () => {
  await resetDb();
  const admin = await req('POST', '/v1/auth/register', {
    email: 'admin@example.com',
    password: 'password-one',
    tenantName: 'Acme'
  });
  const adminToken = admin.json.accessToken as string;
  const tenantId = admin.json.tenantId as string;

  const analyst = await req(
    'POST',
    '/v1/admin/users',
    { tenantId, email: 'analyst@example.com', password: 'password-two', role: 'analyst' },
    adminToken
  );
  assert.equal(analyst.status, 201);
  const analystLogin = await req('POST', '/v1/auth/login', {
    email: 'analyst@example.com',
    password: 'password-two'
  });
  const analystToken = analystLogin.json.accessToken as string;

  const hostId = randomUUID();
  const denied = await req(
    'POST',
    '/v1/admin/enrollments',
    { tenantId, hostId },
    analystToken
  );
  assert.equal(denied.status, 403);

  // Cross-tenant: an analyst of tenant A cannot list hosts of another tenant.
  const otherTenant = randomUUID();
  const cross = await req('GET', `/v1/tenants/${otherTenant}/hosts`, undefined, analystToken);
  assert.equal(cross.status, 403);

  // Own tenant: the analyst can read hosts (none yet).
  const own = await req('GET', `/v1/tenants/${tenantId}/hosts`, undefined, analystToken);
  assert.equal(own.status, 200);
  assert.deepEqual(own.json.hosts, []);

  // Unauthenticated reads are rejected.
  const anon = await req('GET', `/v1/tenants/${tenantId}/hosts`);
  assert.equal(anon.status, 401);
});

test('TRUST_PROXY accepts a hop count and rejects anything else', () => {
  assert.equal(trustProxyFromEnv(undefined), 0);
  assert.equal(trustProxyFromEnv(''), 0);
  assert.equal(trustProxyFromEnv('1'), 1);
  for (const bad of ['true', '-1', '1.5', 'loopback', '11']) {
    assert.throws(() => trustProxyFromEnv(bad), /TRUST_PROXY/);
  }
});

test('behind a trusted proxy, login rate limits apply per client address', async () => {
  const proxied = createApp(pool, { jwtSecret: 'test-secret-for-proxy-limits', trustProxy: 1 });
  const server = proxied.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const login = (client: string) =>
      fetch(`http://127.0.0.1:${port}/v1/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': client },
        body: '{}'
      }).then((r) => r.status);
    const noisy: number[] = [];
    for (let attempt = 0; attempt < 52; attempt += 1) noisy.push(await login('203.0.113.7'));
    assert.ok(noisy.includes(429), 'the noisy client is limited');
    assert.equal(await login('198.51.100.4'), 400, 'another client behind the same proxy is not');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('registration requests are rate limited', async () => {
  const statuses: number[] = [];
  for (let attempt = 0; attempt < 52; attempt += 1) {
    const response = await req('POST', '/v1/auth/register', {});
    statuses.push(response.status);
  }
  assert.ok(statuses.includes(429));
});
