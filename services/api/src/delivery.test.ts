import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { SMTPServer } from 'smtp-server';
import {
  DeliveryError,
  Dispatcher,
  backoffMs,
  classifySmtpError,
  classifyWebPushError,
  dispatchDue,
  smtpTransport,
  transportsFromEnv,
  type DeliveryMessage,
  type Recipient,
  type Transport
} from './notify.js';
import { createApp } from './server.js';
import { DATABASE_URL, JWT_SECRET, applyMigrations, makeHost, makeIncidentWithIntents, makeTenant, request, resetDb } from './testkit.js';

// Issue #20 / #17: delivery outcomes through controlled test transports, and
// the real SMTP transport against a local SMTP server. No external provider
// is contacted and no credential is used.

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 5 });

before(async () => {
  await applyMigrations(pool);
});

after(async () => {
  await pool.end();
});

beforeEach(async () => {
  await resetDb(pool);
});

type Behaviour = 'ok' | 'retry' | 'permanent' | 'gone';

/** Records every send; behaviour per recipient key (default 'ok'). */
function fakeTransport(channel: 'email' | 'webpush', behaviour: (r: Recipient, call: number) => Behaviour = () => 'ok') {
  const sent: { message: DeliveryMessage; recipient: Recipient }[] = [];
  const calls = new Map<string, number>();
  const transport: Transport = {
    channel,
    provider: `fake-${channel}`,
    async send(message, recipient) {
      const n = (calls.get(recipient.key) ?? 0) + 1;
      calls.set(recipient.key, n);
      const b = behaviour(recipient, n);
      if (b === 'retry') throw new DeliveryError('provider unavailable (test)', { retryable: true });
      if (b === 'permanent') throw new DeliveryError('recipient rejected (test)', { retryable: false });
      if (b === 'gone') throw new DeliveryError('subscription gone (test)', { retryable: false, gone: true });
      sent.push({ message, recipient });
      return { providerMessageId: `fake-${sent.length}` };
    }
  };
  return { transport, sent, calls };
}

async function intent(id: string) {
  return (
    await pool.query(
      `SELECT status, attempt_count AS "attemptCount", completed_recipients AS "completed", sent_at AS "sentAt",
              next_attempt_at AS "nextAttemptAt", locked_until AS "lockedUntil", last_error AS "lastError"
       FROM notification_intents WHERE id = $1`,
      [id]
    )
  ).rows[0];
}

async function attempts(id: string) {
  return (
    await pool.query(
      `SELECT outcome, recipient, provider, provider_message_id AS "providerMessageId", detail
       FROM notification_attempts WHERE intent_id = $1 ORDER BY id`,
      [id]
    )
  ).rows;
}

test('email success: every admin/analyst is sent once and the intent is marked sent', async () => {
  const t = await makeTenant(pool);
  const hostId = await makeHost(pool, t.tenantId, 'db-01');
  const { intents } = await makeIncidentWithIntents(pool, t.tenantId, hostId);
  const email = fakeTransport('email');

  const result = await dispatchDue(pool, [email.transport]);
  assert.equal(result.claimed, 1, 'only the email intent is claimed: webpush has no transport');
  assert.equal(result.sent, 1);

  const recipients = email.sent.map((s) => (s.recipient.kind === 'email' ? s.recipient.address : '')).sort();
  assert.deepEqual(recipients, [t.adminEmail, t.analystEmail].sort(), 'read_only_manager is not an email recipient');
  assert.match(email.sent[0].message.subject, /CRITICAL: temperature_c on db-01/);

  const row = await intent(intents.email);
  assert.equal(row.status, 'sent');
  assert.equal(row.attemptCount, 1);
  assert.ok(row.sentAt);
  assert.equal(row.lockedUntil, null);
  const rows = await attempts(intents.email);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.outcome === 'sent' && r.provider === 'fake-email' && r.providerMessageId));

  // The unconfigured channel keeps its intent, untouched, for later delivery.
  const webpush = await intent(intents.webpush);
  assert.equal(webpush.status, 'pending');
  assert.equal(webpush.attemptCount, 0);

  // Running again sends nothing more.
  const again = await dispatchDue(pool, [email.transport]);
  assert.equal(again.claimed, 0);
  assert.equal(email.sent.length, 2);
});

test('retryable failure keeps the intent pending with backoff, then delivers only to the unsent recipient', async () => {
  const t = await makeTenant(pool);
  const hostId = await makeHost(pool, t.tenantId);
  const { intents } = await makeIncidentWithIntents(pool, t.tenantId, hostId);
  const analystKey = `email:${t.analystEmail.toLowerCase()}`;
  const email = fakeTransport('email', (r, call) => (r.key === analystKey && call === 1 ? 'retry' : 'ok'));
  const t0 = new Date();

  const first = await dispatchDue(pool, [email.transport], { now: t0, baseBackoffMs: 60_000 });
  assert.equal(first.retrying, 1);
  let row = await intent(intents.email);
  assert.equal(row.status, 'pending');
  assert.equal(row.attemptCount, 1);
  assert.equal(new Date(row.nextAttemptAt).getTime(), t0.getTime() + 60_000);
  assert.deepEqual(row.completed, [`email:${t.adminEmail.toLowerCase()}`]);
  assert.match(row.lastError, /provider unavailable/);

  // Not due yet: nothing is claimed.
  const early = await dispatchDue(pool, [email.transport], { now: new Date(t0.getTime() + 30_000), baseBackoffMs: 60_000 });
  assert.equal(early.claimed, 0);

  const second = await dispatchDue(pool, [email.transport], { now: new Date(t0.getTime() + 61_000), baseBackoffMs: 60_000 });
  assert.equal(second.sent, 1);
  row = await intent(intents.email);
  assert.equal(row.status, 'sent');
  assert.equal(row.attemptCount, 2);
  // Admin got exactly one message, analyst one successful message after one failure.
  assert.equal(email.sent.filter((s) => s.recipient.key === analystKey).length, 1);
  assert.equal(email.sent.length, 2);
  const outcomes = (await attempts(intents.email)).map((r) => r.outcome);
  assert.deepEqual(outcomes.sort(), ['retry', 'sent', 'sent']);
});

test('permanent failure marks the intent failed without retrying', async () => {
  const t = await makeTenant(pool);
  const hostId = await makeHost(pool, t.tenantId);
  const { intents } = await makeIncidentWithIntents(pool, t.tenantId, hostId);
  const email = fakeTransport('email', () => 'permanent');

  const result = await dispatchDue(pool, [email.transport]);
  assert.equal(result.failed, 1);
  const row = await intent(intents.email);
  assert.equal(row.status, 'failed');
  assert.equal(row.sentAt, null);
  assert.match(row.lastError, /recipient rejected/);
  assert.ok((await attempts(intents.email)).every((r) => r.outcome === 'failed'));
  assert.equal((await dispatchDue(pool, [email.transport])).claimed, 0);
});

test('provider outage: retries are bounded and the intent ends failed, never deleted', async () => {
  const t = await makeTenant(pool);
  const hostId = await makeHost(pool, t.tenantId);
  const { intents } = await makeIncidentWithIntents(pool, t.tenantId, hostId);
  const email = fakeTransport('email', () => 'retry');
  let now = Date.now();
  for (let i = 0; i < 3; i++) {
    await dispatchDue(pool, [email.transport], { now: new Date(now), maxAttempts: 3, baseBackoffMs: 1000 });
    now += 10 * 60_000;
  }
  const row = await intent(intents.email);
  assert.equal(row.status, 'failed');
  assert.equal(row.attemptCount, 3);
  assert.match(row.lastError, /retries exhausted after 3 attempts/);
  assert.equal((await attempts(intents.email)).length, 6);
});

test('web push: a gone subscription is removed; delivery to the others still succeeds', async () => {
  const t = await makeTenant(pool);
  const hostId = await makeHost(pool, t.tenantId);
  const { intents } = await makeIncidentWithIntents(pool, t.tenantId, hostId);
  const goneId = randomUUID();
  await pool.query(
    `INSERT INTO webpush_subscriptions (id, tenant_id, user_id, endpoint, p256dh, auth) VALUES
       ($1, $2, $3, 'https://push.example.invalid/gone', 'k', 'a'),
       (gen_random_uuid(), $2, $4, 'https://push.example.invalid/ok', 'k', 'a')`,
    [goneId, t.tenantId, t.adminId, t.analystId]
  );
  const push = fakeTransport('webpush', (r) => (r.key === `webpush:${goneId}` ? 'gone' : 'ok'));
  const result = await dispatchDue(pool, [push.transport]);
  assert.equal(result.sent, 1);
  assert.equal(push.sent.length, 1);
  const row = await intent(intents.webpush);
  assert.equal(row.status, 'sent');
  assert.match(row.lastError, /^partial: /);
  const left = await pool.query('SELECT id FROM webpush_subscriptions WHERE tenant_id = $1', [t.tenantId]);
  assert.equal(left.rowCount, 1);
});

test('no recipients: the intent is suppressed with a skipped attempt', async () => {
  const t = await makeTenant(pool);
  const hostId = await makeHost(pool, t.tenantId);
  const { intents } = await makeIncidentWithIntents(pool, t.tenantId, hostId);
  const push = fakeTransport('webpush');
  const result = await dispatchDue(pool, [push.transport]);
  assert.equal(result.suppressed, 1);
  assert.equal((await intent(intents.webpush)).status, 'suppressed');
  const rows = await attempts(intents.webpush);
  assert.deepEqual(rows.map((r) => [r.outcome, r.detail]), [['skipped', 'no recipients configured for channel']]);
});

test('concurrent dispatchers never deliver the same recipient twice', async () => {
  const t = await makeTenant(pool);
  const hostId = await makeHost(pool, t.tenantId);
  for (let i = 0; i < 5; i++) await makeIncidentWithIntents(pool, t.tenantId, hostId);
  const email = fakeTransport('email');
  await Promise.all([1, 2, 3].map(() => dispatchDue(pool, [email.transport], { batchSize: 2 })));
  await dispatchDue(pool, [email.transport]);
  const keys = email.sent.map((s) => `${s.message.intentId}|${s.recipient.key}`);
  assert.equal(keys.length, 10);
  assert.equal(new Set(keys).size, 10);
});

test('a dispatcher whose lease ran out stops instead of sending what another dispatcher took over', async () => {
  const t = await makeTenant(pool);
  const hostId = await makeHost(pool, t.tenantId);
  const { intents } = await makeIncidentWithIntents(pool, t.tenantId, hostId);
  // Two recipients (the admin and the analyst). The slow provider takes
  // longer than the lease for the first one.
  const sendsTo = new Map<string, number>();
  const counting = (delayMs: number): Transport => ({
    channel: 'email',
    provider: 'fake-email',
    async send(_message, recipient) {
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      sendsTo.set(recipient.key, (sendsTo.get(recipient.key) ?? 0) + 1);
      return { providerMessageId: null };
    }
  });
  const t0 = new Date();
  const slow = dispatchDue(pool, [counting(800)], { now: t0, lockMs: 200 });
  await new Promise((resolve) => setTimeout(resolve, 150));
  // A second dispatcher runs after the first one's lease has expired (its
  // clock is set well past the lease, so a slow machine cannot blur this).
  const takeover = await dispatchDue(pool, [counting(0)], { now: new Date(t0.getTime() + 2_000), lockMs: 60_000 });
  assert.equal(takeover.claimed, 1);
  assert.equal(takeover.sent, 1);
  const first = await slow;
  assert.equal(first.sent, 0, 'the first dispatcher stops once it sees the lease is gone');

  // The second recipient was sent once, by the dispatcher holding the lease.
  // (The first recipient was sent by both: at-least-once, as documented.)
  const counts = [...sendsTo.values()].sort();
  assert.deepEqual(counts, [1, 2]);
  const row = await intent(intents.email);
  assert.equal(row.status, 'sent');
  assert.equal(row.attemptCount, 1);
});

test('recipients come only from the intent tenant', async () => {
  const a = await makeTenant(pool, 'A');
  const b = await makeTenant(pool, 'B');
  const hostA = await makeHost(pool, a.tenantId);
  await makeIncidentWithIntents(pool, a.tenantId, hostA);
  await pool.query(
    `INSERT INTO webpush_subscriptions (tenant_id, user_id, endpoint, p256dh, auth) VALUES ($1, $2, 'https://push.example.invalid/b', 'k', 'a')`,
    [b.tenantId, b.adminId]
  );
  const email = fakeTransport('email');
  const push = fakeTransport('webpush');
  await dispatchDue(pool, [email.transport, push.transport]);
  const addresses = email.sent.map((s) => (s.recipient.kind === 'email' ? s.recipient.address : ''));
  assert.ok(!addresses.includes(b.adminEmail) && !addresses.includes(b.analystEmail));
  assert.equal(push.sent.length, 0, "tenant B's push subscription must not receive tenant A's alert");
});

test('host offline alerts are off unless configured, and the setting is checked', async () => {
  const { hostOfflineAlertSecondsFromEnv } = await import('./offline.js');
  assert.equal(hostOfflineAlertSecondsFromEnv({}), null);
  assert.equal(hostOfflineAlertSecondsFromEnv({ HOST_OFFLINE_ALERT_AFTER_SECONDS: ' ' }), null);
  assert.equal(hostOfflineAlertSecondsFromEnv({ HOST_OFFLINE_ALERT_AFTER_SECONDS: '600' }), 600);
  for (const bad of ['30', '1.5', 'ten', '999999999']) {
    assert.throws(() => hostOfflineAlertSecondsFromEnv({ HOST_OFFLINE_ALERT_AFTER_SECONDS: bad }), /HOST_OFFLINE_ALERT_AFTER_SECONDS/);
  }
});

test('a silent host gets one offline incident, is notified, recovers, and stays quiet once resolved by hand', async () => {
  const { checkOfflineHosts } = await import('./offline.js');
  const t = await makeTenant(pool);
  const silent = await makeHost(pool, t.tenantId, 'silent');
  const fresh = await makeHost(pool, t.tenantId, 'fresh');
  await pool.query(`UPDATE hosts SET last_seen_at = now() - interval '20 minutes' WHERE id = $1`, [silent]);
  const offlineIncidents = async () =>
    (
      await pool.query(
        `SELECT id, host_id AS "hostId", status, severity, current_value AS "silentSeconds"
         FROM incidents WHERE rule_key = 'host_offline' ORDER BY opened_at`
      )
    ).rows;

  const first = await checkOfflineHosts(pool, 600);
  assert.equal(first.incidentsOpened, 1);
  const [incident] = await offlineIncidents();
  assert.equal(incident.hostId, silent);
  assert.equal(incident.severity, 'critical');
  assert.ok(incident.silentSeconds >= 1199);
  assert.notEqual(incident.hostId, fresh);
  const intents = await pool.query('SELECT channel FROM notification_intents WHERE incident_id = $1 ORDER BY channel', [incident.id]);
  assert.deepEqual(intents.rows.map((r) => r.channel), ['email', 'webpush']);

  // The email says what happened, though the incident has no metric.
  const email = fakeTransport('email');
  await dispatchDue(pool, [email.transport]);
  assert.ok(email.sent.length > 0);
  assert.match(email.sent[0].message.subject, /CRITICAL: stopped reporting on silent/);
  assert.match(email.sent[0].message.text, /Silent for: \d+ seconds/);

  // A second pass opens nothing new.
  assert.equal((await checkOfflineHosts(pool, 600)).incidentsOpened, 0);

  // The host reports again: the incident resolves.
  await pool.query('UPDATE hosts SET last_seen_at = now() WHERE id = $1', [silent]);
  assert.equal((await checkOfflineHosts(pool, 600)).incidentsRecovered, 1);
  assert.equal((await offlineIncidents())[0].status, 'resolved');

  // It goes silent again: a new incident. Someone resolves it by hand
  // (a retired host), and no new one opens until the host reports again.
  await pool.query(`UPDATE hosts SET last_seen_at = now() - interval '20 minutes' WHERE id = $1`, [silent]);
  assert.equal((await checkOfflineHosts(pool, 600)).incidentsOpened, 1);
  await pool.query(`UPDATE incidents SET status = 'resolved', resolved_at = now() WHERE rule_key = 'host_offline' AND status = 'open'`);
  assert.equal((await checkOfflineHosts(pool, 600)).incidentsOpened, 0);
  await pool.query(`UPDATE hosts SET last_seen_at = now() - interval '11 minutes' WHERE id = $1`, [silent]);
  assert.equal((await checkOfflineHosts(pool, 600)).incidentsOpened, 0, 'still no report since the manual resolve');
});

test('a deleted tenant is not checked for offline hosts', async () => {
  const { checkOfflineHosts } = await import('./offline.js');
  const t = await makeTenant(pool);
  const host = await makeHost(pool, t.tenantId);
  await pool.query(`UPDATE hosts SET last_seen_at = now() - interval '1 hour' WHERE id = $1`, [host]);
  await pool.query('UPDATE tenants SET deleted_at = now() WHERE id = $1', [t.tenantId]);
  const result = await checkOfflineHosts(pool, 600);
  assert.equal(result.incidentsOpened, 0);
});

test('error classification and backoff', () => {
  assert.equal(classifySmtpError({ responseCode: 550, message: 'no such user' }).retryable, false);
  assert.equal(classifySmtpError({ responseCode: 451, message: 'try later' }).retryable, true);
  assert.equal(classifySmtpError({ code: 'ECONNECTION', message: 'refused' }).retryable, true);
  assert.equal(classifySmtpError({ code: 'EENVELOPE', message: 'bad rcpt' }).retryable, false);
  assert.equal(classifySmtpError({ code: 'EENVELOPE', responseCode: 451, message: 'busy' }).retryable, true);
  assert.equal(classifyWebPushError({ statusCode: 410 }).gone, true);
  assert.equal(classifyWebPushError({ statusCode: 404 }).retryable, false);
  assert.equal(classifyWebPushError({ statusCode: 429 }).retryable, true);
  assert.equal(classifyWebPushError({ statusCode: 503 }).retryable, true);
  assert.equal(classifyWebPushError({ statusCode: 400 }).retryable, false);
  assert.equal(classifyWebPushError(new Error('socket hang up')).retryable, true);
  assert.equal(backoffMs(1, 1000, 60_000), 1000);
  assert.equal(backoffMs(3, 1000, 60_000), 4000);
  assert.equal(backoffMs(20, 1000, 60_000), 60_000);
});

test('transports are enabled only by explicit, complete configuration', () => {
  assert.equal(transportsFromEnv({}).transports.length, 0);
  const incomplete = transportsFromEnv({ NOTIFY_EMAIL_ENABLED: 'true', NOTIFY_WEBPUSH_ENABLED: 'true' });
  assert.equal(incomplete.transports.length, 0);
  assert.equal(incomplete.problems.length, 2);
  const configured = transportsFromEnv({ NOTIFY_EMAIL_ENABLED: 'true', NOTIFY_EMAIL_FROM: 'alerts@example.invalid', SMTP_HOST: 'localhost' });
  assert.deepEqual(configured.transports.map((t) => t.channel), ['email']);
  // Settings alone do not enable a channel.
  assert.equal(transportsFromEnv({ NOTIFY_EMAIL_FROM: 'a@example.invalid', SMTP_HOST: 'localhost' }).transports.length, 0);
});

/** A local SMTP server whose reply is chosen per recipient. */
async function localSmtp(reply: (rcpt: string) => 'ok' | 'temp' | 'perm') {
  const accepted: { to: string; raw: string }[] = [];
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS'],
    logger: false,
    onRcptTo(address, _session, callback) {
      const r = reply(address.address);
      if (r === 'temp') return callback(Object.assign(new Error('mailbox busy'), { responseCode: 451 }));
      if (r === 'perm') return callback(Object.assign(new Error('no such user'), { responseCode: 550 }));
      callback();
    },
    onData(stream, session, callback) {
      let raw = '';
      stream.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      stream.on('end', () => {
        for (const r of session.envelope.rcptTo) accepted.push({ to: r.address, raw });
        callback();
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.server.address() as AddressInfo).port;
  return { server, port, accepted, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test('SMTP transport against a local SMTP server: 250 accepted, 451 retried, 550 failed', async () => {
  const t = await makeTenant(pool);
  const hostId = await makeHost(pool, t.tenantId, 'smtp-host');
  const { intents } = await makeIncidentWithIntents(pool, t.tenantId, hostId);
  let analystCalls = 0;
  const smtp = await localSmtp((rcpt) => {
    if (rcpt === t.analystEmail) return ++analystCalls === 1 ? 'temp' : 'ok';
    return 'ok';
  });
  try {
    // Plain SMTP to a local test server only; production config requires TLS.
    const transport = smtpTransport({ url: `smtp://127.0.0.1:${smtp.port}`, from: 'alerts@example.invalid', provider: 'local-smtp' });
    const t0 = new Date();
    const first = await dispatchDue(pool, [transport], { now: t0, baseBackoffMs: 1000 });
    assert.equal(first.retrying, 1);
    assert.deepEqual(smtp.accepted.map((a) => a.to), [t.adminEmail]);
    assert.match(smtp.accepted[0].raw, /Subject: \[Servitor\] CRITICAL: temperature_c on smtp-host/);
    assert.match(smtp.accepted[0].raw, /Message-ID: <[0-9a-f]{32}@servitor\.notification>/i);

    const second = await dispatchDue(pool, [transport], { now: new Date(t0.getTime() + 2000), baseBackoffMs: 1000 });
    assert.equal(second.sent, 1);
    assert.deepEqual(smtp.accepted.map((a) => a.to).sort(), [t.adminEmail, t.analystEmail].sort());
    const rows = await attempts(intents.email);
    assert.deepEqual(rows.map((r) => r.outcome).sort(), ['retry', 'sent', 'sent']);
    assert.ok(rows.filter((r) => r.outcome === 'sent').every((r) => r.provider === 'local-smtp' && r.providerMessageId));
    assert.match(rows.find((r) => r.outcome === 'retry')!.detail, /451/);
  } finally {
    await smtp.close();
  }

  // Permanent rejection.
  await resetDb(pool);
  const t2 = await makeTenant(pool);
  const host2 = await makeHost(pool, t2.tenantId);
  const second = await makeIncidentWithIntents(pool, t2.tenantId, host2);
  const rejecting = await localSmtp(() => 'perm');
  try {
    const transport = smtpTransport({ url: `smtp://127.0.0.1:${rejecting.port}`, from: 'alerts@example.invalid' });
    const r = await dispatchDue(pool, [transport]);
    assert.equal(r.failed, 1);
    assert.equal((await intent(second.intents.email)).status, 'failed');
  } finally {
    await rejecting.close();
  }
});

test('end to end: agent telemetry -> policy -> incident -> dispatch -> provider acceptance', async () => {
  const t = await makeTenant(pool);
  const email = fakeTransport('email');
  const dispatcher = new Dispatcher(pool, [email.transport]);
  const app = createApp(pool, { jwtSecret: JWT_SECRET, dispatcher });
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const policy = await request(
      baseUrl,
      'POST',
      `/v1/tenants/${t.tenantId}/policies`,
      { name: 'CPU temp', metric: 'temperature_c', warningThreshold: 70, criticalThreshold: 80, sustainedSeconds: 0, hysteresis: 2, enabled: true },
      t.adminToken
    );
    assert.equal(policy.status, 201);
    const hostId = randomUUID();
    const enrollment = await request(baseUrl, 'POST', '/v1/admin/enrollments', { tenantId: t.tenantId, hostId }, t.adminToken);
    const enrolled = await request(baseUrl, 'POST', '/v1/agents/enroll', { enrollmentToken: enrollment.json.enrollmentToken, hostId });
    assert.equal(enrolled.status, 201);

    const ingestedAt = Date.now();
    const ingested = await request(
      baseUrl,
      'POST',
      '/v1/telemetry',
      {
        hostId,
        agentVersion: 'e2e-test',
        sequence: 1,
        batchId: randomUUID(),
        metrics: [{ name: 'temperature_c', value: 85, unit: 'celsius', observedAt: new Date().toISOString() }]
      },
      enrolled.json.credential as string
    );
    assert.equal(ingested.status, 202);

    for (let i = 0; i < 100 && email.sent.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    const acceptedAt = Date.now();
    assert.equal(email.sent.length, 2, 'admin and analyst should each receive the alert');
    const notifications = await request(baseUrl, 'GET', `/v1/tenants/${t.tenantId}/notifications`, undefined, t.adminToken);
    const list = notifications.json.notifications as { channel: string; status: string; attempts: unknown[] }[];
    assert.equal(list.find((n) => n.channel === 'email')?.status, 'sent');
    assert.equal(list.find((n) => n.channel === 'webpush')?.status, 'pending');
    assert.deepEqual(notifications.json.deliveryChannels, ['email']);
    // Local, in-process path only; this is not a provider delivery measurement.
    assert.ok(acceptedAt - ingestedAt < 5000);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('web push subscription API: https only, tenant scoped, owner or admin may delete', async () => {
  const t = await makeTenant(pool);
  const other = await makeTenant(pool, 'Other');
  const app = createApp(pool, { jwtSecret: JWT_SECRET });
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const keys = { p256dh: 'BPk', auth: 'aut' };
    const insecure = await request(baseUrl, 'POST', `/v1/tenants/${t.tenantId}/webpush-subscriptions`, { endpoint: 'http://push.example.invalid/x', keys }, t.adminToken);
    assert.equal(insecure.status, 400);
    const created = await request(baseUrl, 'POST', `/v1/tenants/${t.tenantId}/webpush-subscriptions`, { endpoint: 'https://push.example.invalid/x', keys }, t.adminToken);
    assert.equal(created.status, 201);
    const cross = await request(baseUrl, 'POST', `/v1/tenants/${t.tenantId}/webpush-subscriptions`, { endpoint: 'https://push.example.invalid/y', keys }, other.adminToken);
    assert.equal(cross.status, 403);
    const crossDelete = await request(baseUrl, 'DELETE', `/v1/tenants/${other.tenantId}/webpush-subscriptions/${created.json.id}`, undefined, other.adminToken);
    assert.equal(crossDelete.status, 404);
    const deleted = await request(baseUrl, 'DELETE', `/v1/tenants/${t.tenantId}/webpush-subscriptions/${created.json.id}`, undefined, t.adminToken);
    assert.equal(deleted.status, 204);
    const key = await request(baseUrl, 'GET', '/v1/webpush/public-key');
    assert.equal(key.status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('migrations: one list, numbered in order, and safe to apply twice', async () => {
  const { applyMigrations: applySchema, migrationFiles } = await import('./schema.js');
  const names = await migrationFiles();
  assert.ok(names.length >= 4);
  names.forEach((name, i) => assert.equal(name.slice(0, 3), String(i + 1).padStart(3, '0'), `${name} is out of sequence`));
  // Already applied by before(); a second run must change nothing and not fail.
  assert.deepEqual(await applySchema(pool), names);
});
