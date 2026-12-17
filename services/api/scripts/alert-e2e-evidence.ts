// End-to-end alert dispatch evidence (issue #17).
//
// Exercises the real path: agent telemetry (enrolled credential) -> policy
// evaluation -> incident -> notification intent -> dispatcher -> SMTP
// transport -> provider acceptance, and records each timestamp separately.
//
// Destination:
//   default            a local SMTP capture server started by this script
//                      (a controlled test destination; nothing leaves the
//                      machine). It also records the destination receipt time.
//   EVIDENCE_SMTP_URL  a provider sandbox (e.g. a Mailtrap/Mailpit/SES
//                      sandbox SMTP URL). Read from the environment only;
//                      it is never printed. Provider acceptance is recorded;
//                      inbox delivery must be confirmed in the provider's
//                      sandbox UI/API and added to the record by hand.
//   EVIDENCE_TO        recipient address (default: a generated
//                      example.invalid address; set a sandbox inbox address
//                      when using a provider).
//
// Database: DATABASE_URL must point at a disposable database; the script
// applies migrations and creates one uniquely named tenant, which it
// deletes again (purge) unless EVIDENCE_KEEP=1.
//
//   cd services/api
//   DATABASE_URL=postgres://.../servitor_evidence npx tsx scripts/alert-e2e-evidence.ts
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { SMTPServer } from 'smtp-server';
import { createApp } from '../src/server.js';
import { Dispatcher, smtpTransport } from '../src/notify.js';
import { purgeTenant } from '../src/lifecycle.js';
import { hashPassword, signJwt } from '../src/auth.js';

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('set DATABASE_URL to a disposable database');
const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 5 });
const jwtSecret = randomUUID() + randomUUID();
const providerUrl = process.env.EVIDENCE_SMTP_URL;
const to = process.env.EVIDENCE_TO ?? `evidence-${randomUUID().slice(0, 8)}@example.invalid`;

async function main() {
  for (const m of ['001_initial.sql', '002_identity.sql', '003_dashboard.sql', '004_delivery_lifecycle.sql', '005_hot_path_indexes.sql']) {
    await pool.query(await readFile(fileURLToPath(new URL(`../src/migrations/${m}`, import.meta.url)), 'utf8'));
  }

  // Controlled destination (unless a provider sandbox is configured).
  let received: { at: number; to: string[]; messageId: string | null } | null = null;
  let capture: SMTPServer | null = null;
  let smtpUrl = providerUrl;
  if (!smtpUrl) {
    capture = new SMTPServer({
      authOptional: true,
      disabledCommands: ['STARTTLS'],
      logger: false,
      onData(stream, session, cb) {
        let raw = '';
        stream.on('data', (c: Buffer) => (raw += c.toString()));
        stream.on('end', () => {
          received = {
            at: Date.now(),
            to: session.envelope.rcptTo.map((r) => r.address),
            messageId: /^Message-ID:\s*(\S+)/im.exec(raw)?.[1] ?? null
          };
          cb();
        });
      }
    });
    await new Promise<void>((r) => capture!.listen(0, '127.0.0.1', r));
    smtpUrl = `smtp://127.0.0.1:${(capture.server.address() as AddressInfo).port}`;
  }
  const transport = smtpTransport({
    url: smtpUrl,
    from: process.env.EVIDENCE_FROM ?? 'Servitor Evidence <alerts@example.invalid>',
    provider: providerUrl ? (process.env.EVIDENCE_PROVIDER_LABEL ?? 'smtp-provider-sandbox') : 'local-smtp-capture'
  });
  const dispatcher = new Dispatcher(pool, [transport], { appBaseUrl: null });
  const app = createApp(pool, { jwtSecret, dispatcher });
  const server = app.listen(0);
  await new Promise<void>((r) => server.once('listening', () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };

  const tenantId = randomUUID();
  const adminId = randomUUID();
  try {
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, `evidence-${tenantId.slice(0, 8)}`]);
    await pool.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [adminId, to, hashPassword(randomUUID())]);
    await pool.query(`INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, 'tenant_admin')`, [tenantId, adminId]);
    const token = signJwt(adminId, to, jwtSecret);
    const policy = await call(
      'POST',
      `/v1/tenants/${tenantId}/policies`,
      { name: 'Evidence CPU package temp', metric: 'temperature_c', warningThreshold: 70, criticalThreshold: 85, sustainedSeconds: 0, hysteresis: 2, enabled: true },
      token
    );
    if (policy.status !== 201) throw new Error(`policy: ${policy.status}`);
    const hostId = randomUUID();
    const enrollment = await call('POST', '/v1/admin/enrollments', { tenantId, hostId }, token);
    const enrolled = await call('POST', '/v1/agents/enroll', { enrollmentToken: enrollment.json.enrollmentToken, hostId });
    if (enrolled.status !== 201) throw new Error(`enroll: ${enrolled.status}`);

    const observedAt = new Date();
    const sent = Date.now();
    const ingest = await call(
      'POST',
      '/v1/telemetry',
      { hostId, agentVersion: 'evidence', sequence: 1, batchId: randomUUID(), metrics: [{ name: 'temperature_c', value: 91, unit: 'celsius', source: 'evidence', observedAt: observedAt.toISOString() }] },
      enrolled.json.credential as string
    );
    const accepted = Date.now();
    if (ingest.status !== 202) throw new Error(`telemetry: ${ingest.status}`);

    let attempt: Record<string, unknown> | undefined;
    for (let i = 0; i < 300 && !attempt; i++) {
      const r = await pool.query(
        `SELECT a.outcome, a.attempted_at AS "attemptedAt", a.duration_ms AS "durationMs", a.provider, a.provider_message_id AS "providerMessageId",
                a.detail, i.created_at AS "intentCreatedAt", i.status, inc.opened_at AS "incidentOpenedAt"
         FROM notification_attempts a JOIN notification_intents i ON i.id = a.intent_id JOIN incidents inc ON inc.id = i.incident_id
         WHERE a.tenant_id = $1 AND i.channel = 'email' ORDER BY a.id LIMIT 1`,
        [tenantId]
      );
      attempt = r.rows[0];
      if (!attempt) await new Promise((r2) => setTimeout(r2, 20));
    }
    if (!attempt) throw new Error('no delivery attempt recorded within 6 s');
    for (let i = 0; i < 100 && capture && !received; i++) await new Promise((r2) => setTimeout(r2, 20));

    const ms = (d: unknown) => new Date(d as string).getTime();
    const attemptedAt = ms(attempt.attemptedAt);
    const rcv = received as { at: number; to: string[]; messageId: string | null } | null;
    const record = {
      recordedAt: new Date().toISOString(),
      path: 'agent telemetry -> evaluation -> incident -> intent -> dispatcher -> SMTP transport',
      destination: providerUrl ? 'provider sandbox (URL withheld)' : 'local SMTP capture server (controlled test destination)',
      provider: attempt.provider,
      outcome: attempt.outcome,
      intentStatus: attempt.status,
      providerMessageId: attempt.providerMessageId,
      detail: attempt.detail,
      timestamps: {
        telemetryPostedAt: new Date(sent).toISOString(),
        telemetryAcceptedAt: new Date(accepted).toISOString(),
        incidentOpenedAt: new Date(ms(attempt.incidentOpenedAt)).toISOString(),
        intentCreatedAt: new Date(ms(attempt.intentCreatedAt)).toISOString(),
        providerAcceptedAt: new Date(attemptedAt).toISOString(),
        destinationReceivedAt: rcv ? new Date(rcv.at).toISOString() : null
      },
      latencyMs: {
        ingestToIntent: ms(attempt.intentCreatedAt) - accepted,
        ingestToProviderAcceptance_dispatch: attemptedAt - accepted,
        smtpSessionDuration: attempt.durationMs,
        ingestToDestinationReceipt: rcv ? rcv.at - accepted : null
      },
      destinationCheck: rcv
        ? { recipientMatched: rcv.to.includes(to), messageIdMatched: rcv.messageId === attempt.providerMessageId }
        : 'confirm inbox delivery in the provider sandbox and record it here',
      environment: { node: process.version, platform: `${process.platform}/${process.arch}` },
      caveat:
        'Provider acceptance (SMTP 250) is not proof that a person received or read the alert. Local runs exclude real network and provider latency.'
    };
    console.log(JSON.stringify(record, null, 2));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    if (capture) await new Promise<void>((r) => capture!.close(() => r()));
    if (process.env.EVIDENCE_KEEP !== '1') await purgeTenant(pool, tenantId, { dryRun: false });
    await pool.end();
  }
}

await main();
