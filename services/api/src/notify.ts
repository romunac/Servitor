import { createHash } from 'node:crypto';
import nodemailer from 'nodemailer';
import { sendNotification } from 'web-push';
import type pg from 'pg';
import { reportError } from './observability.js';

type Db = Pick<pg.Pool, 'connect' | 'query'>;

export type Channel = 'email' | 'webpush';

export type Recipient =
  | { kind: 'email'; key: string; address: string }
  | { kind: 'webpush'; key: string; subscriptionId: string; endpoint: string; p256dh: string; auth: string };

export interface DeliveryMessage {
  intentId: string;
  tenantId: string;
  incidentId: string;
  channel: Channel;
  severity: string;
  subject: string;
  text: string;
  url: string | null;
}

export interface DeliveryReceipt {
  providerMessageId?: string | null;
}

/**
 * A provider transport. `send` resolves when the provider has accepted the
 * message (an SMTP 250, or a Push Service 201). That is acceptance, not
 * proof that a person saw it. It throws DeliveryError (or anything else,
 * which is treated as retryable) when the provider did not accept it.
 */
export interface Transport {
  channel: Channel;
  provider: string;
  send(message: DeliveryMessage, recipient: Recipient): Promise<DeliveryReceipt>;
}

export class DeliveryError extends Error {
  readonly retryable: boolean;
  /** The recipient no longer exists (e.g. a Web Push 404/410). */
  readonly gone: boolean;
  constructor(message: string, options: { retryable: boolean; gone?: boolean }) {
    super(message);
    this.name = 'DeliveryError';
    this.retryable = options.retryable;
    this.gone = options.gone ?? false;
  }
}

export interface DispatchOptions {
  now?: Date;
  batchSize?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  lockMs?: number;
  appBaseUrl?: string | null;
}

/**
 * Dispatch settings from the environment, shared by the API's background
 * dispatcher and `npm run jobs -- dispatch`, so both retry the same way.
 */
export function dispatchOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): DispatchOptions {
  return {
    appBaseUrl: env.APP_BASE_URL || null,
    maxAttempts: Number(env.NOTIFY_MAX_ATTEMPTS) || undefined,
    baseBackoffMs: Number(env.NOTIFY_BASE_BACKOFF_MS) || undefined
  };
}

export interface DispatchResult {
  claimed: number;
  sent: number;
  failed: number;
  retrying: number;
  suppressed: number;
}

const DETAIL_LIMIT = 500;

function truncate(value: string, limit = DETAIL_LIMIT): string {
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

/** Exponential backoff: base, 2×base, 4×base, … capped at maxBackoffMs. */
export function backoffMs(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
}

function emailKey(address: string): string {
  return `email:${address.trim().toLowerCase()}`;
}

/**
 * Deliver due notification intents through the configured transports.
 *
 * Only channels with a transport are claimed; intents for an unconfigured
 * channel stay 'pending' so they are delivered once it is configured. Each
 * intent is claimed with a lease (locked_until) via FOR UPDATE SKIP LOCKED,
 * so several API instances can run this concurrently. Delivery is
 * at-least-once: if a process dies after the provider accepted a message
 * but before the outcome was written, the lease expires and that recipient
 * may be sent the message again.
 */
export async function dispatchDue(db: Db, transports: Transport[], options: DispatchOptions = {}): Promise<DispatchResult> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? 25;
  const maxAttempts = options.maxAttempts ?? 8;
  const baseBackoffMs = options.baseBackoffMs ?? 30_000;
  const maxBackoffMs = options.maxBackoffMs ?? 60 * 60 * 1000;
  const lockMs = options.lockMs ?? 120_000;
  const appBaseUrl = options.appBaseUrl ?? null;
  const result: DispatchResult = { claimed: 0, sent: 0, failed: 0, retrying: 0, suppressed: 0 };
  const byChannel = new Map(transports.map((t) => [t.channel, t]));
  if (byChannel.size === 0) return result;

  const claimed = await db.query(
    `UPDATE notification_intents SET locked_until = $1::timestamptz + ($2::int * interval '1 millisecond'), updated_at = $1
     WHERE id IN (
       SELECT id FROM notification_intents
       -- JS dates have millisecond precision, PostgreSQL microsecond: an
       -- intent created in the same millisecond as $1 is due.
       WHERE status = 'pending' AND next_attempt_at < $1::timestamptz + interval '1 millisecond'
         AND (locked_until IS NULL OR locked_until <= $1)
         AND channel = ANY($3::text[])
       ORDER BY next_attempt_at
       LIMIT $4
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, tenant_id AS "tenantId", incident_id AS "incidentId", channel, dedup_key AS "dedupKey",
               attempt_count AS "attemptCount", completed_recipients AS "completedRecipients", sent_at AS "sentAt",
               locked_until AS "lockedUntil"`,
    [now, lockMs, [...byChannel.keys()], batchSize]
  );
  result.claimed = claimed.rowCount ?? 0;
  const startedAt = Date.now();

  for (const intent of claimed.rows as {
    id: string;
    tenantId: string;
    incidentId: string;
    channel: Channel;
    dedupKey: string;
    attemptCount: number;
    completedRecipients: string[];
    sentAt: Date | null;
    lockedUntil: Date;
  }[]) {
    const transport = byChannel.get(intent.channel)!;
    const outcome = await deliverIntent(db, transport, intent, {
      now,
      maxAttempts,
      baseBackoffMs,
      maxBackoffMs,
      appBaseUrl,
      // The batch shares one claim time; a lease renewed later in the batch
      // runs from the time that has passed since, on the same clock.
      leaseUntil: () => new Date(now.getTime() + (Date.now() - startedAt) + lockMs)
    });
    result[outcome] += 1;
  }
  return result;
}

async function deliverIntent(
  db: Db,
  transport: Transport,
  intent: {
    id: string;
    tenantId: string;
    incidentId: string;
    channel: Channel;
    dedupKey: string;
    attemptCount: number;
    completedRecipients: string[];
    sentAt: Date | null;
    lockedUntil: Date;
  },
  opts: {
    now: Date;
    maxAttempts: number;
    baseBackoffMs: number;
    maxBackoffMs: number;
    appBaseUrl: string | null;
    leaseUntil: () => Date;
  }
): Promise<'sent' | 'failed' | 'retrying' | 'suppressed'> {
  const { tenantId } = intent;
  const client = await db.connect();
  // The intent's lease, identified by its locked_until value. Every write
  // checks it is still ours and extends it. A batch of intents is delivered
  // one after another, and a slow provider can outlast the lease: another
  // dispatcher may then claim the intent, and this one must stop instead of
  // sending to the recipients that the other is now handling.
  const lease = { until: intent.lockedUntil };
  const renew = async (extra = '', params: unknown[] = []): Promise<boolean> => {
    const next = opts.leaseUntil();
    const renewed = await client.query(
      `UPDATE notification_intents SET locked_until = $3${extra}
       WHERE id = $1 AND tenant_id = $2 AND locked_until = $4 RETURNING locked_until AS "lockedUntil"`,
      [intent.id, tenantId, next, lease.until, ...params]
    );
    if (!renewed.rowCount) return false;
    lease.until = renewed.rows[0].lockedUntil as Date;
    return true;
  };
  const leaseLost = (): 'retrying' => {
    console.warn('notification_lease_lost', { intentId: intent.id });
    return 'retrying';
  };
  try {
    if (!(await renew())) return leaseLost();
    // Read everything for this intent inside its own tenant scope.
    await client.query('BEGIN');
    await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
    const incident = await client.query(
      `SELECT i.id, i.severity, i.metric, i.rule_key AS "ruleKey", i.current_value AS "currentValue", i.opened_at AS "openedAt",
              i.status, h.id AS "hostId", h.name AS "hostName"
       FROM incidents i JOIN hosts h ON h.id = i.host_id AND h.tenant_id = i.tenant_id
       WHERE i.id = $1 AND i.tenant_id = $2`,
      [intent.incidentId, tenantId]
    );
    const recipients: Recipient[] = [];
    if (intent.channel === 'email') {
      const rows = await client.query(
        `SELECT DISTINCT u.email FROM tenant_memberships m JOIN users u ON u.id = m.user_id
         WHERE m.tenant_id = $1 AND m.role IN ('tenant_admin', 'analyst') ORDER BY u.email`,
        [tenantId]
      );
      for (const r of rows.rows as { email: string }[]) {
        recipients.push({ kind: 'email', key: emailKey(r.email), address: r.email });
      }
    } else {
      const rows = await client.query(
        `SELECT id, endpoint, p256dh, auth FROM webpush_subscriptions WHERE tenant_id = $1 ORDER BY created_at`,
        [tenantId]
      );
      for (const r of rows.rows as { id: string; endpoint: string; p256dh: string; auth: string }[]) {
        recipients.push({ kind: 'webpush', key: `webpush:${r.id}`, subscriptionId: r.id, endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth });
      }
    }
    await client.query('COMMIT');

    if (incident.rowCount === 0) {
      await finish(client, intent, lease.until, 'suppressed', 'incident not found for tenant', opts.now);
      await recordAttempt(client, intent, { outcome: 'skipped', detail: 'incident not found for tenant', provider: transport.provider });
      return 'suppressed';
    }
    const completed = new Set(intent.completedRecipients);
    const pending = recipients.filter((r) => !completed.has(r.key));
    if (recipients.length === 0 || pending.length === 0) {
      if (intent.sentAt || completed.size > 0) {
        await finish(client, intent, lease.until, intent.sentAt ? 'sent' : 'failed', intent.sentAt ? null : 'all recipients rejected', opts.now);
        return intent.sentAt ? 'sent' : 'failed';
      }
      await recordAttempt(client, intent, { outcome: 'skipped', detail: 'no recipients configured for channel', provider: transport.provider });
      await finish(client, intent, lease.until, 'suppressed', 'no recipients configured for channel', opts.now);
      return 'suppressed';
    }

    const row = incident.rows[0];
    const severity = intent.dedupKey.split(':').pop() || String(row.severity);
    const hostLabel = (row.hostName as string | null) ?? (row.hostId as string);
    const url = opts.appBaseUrl ? `${opts.appBaseUrl.replace(/\/$/, '')}/incidents/${intent.incidentId}` : null;
    // A host_offline incident (offline.ts) has no metric: its value is how
    // long the host had been silent when the incident opened.
    const offline = row.ruleKey === 'host_offline';
    const message: DeliveryMessage = {
      intentId: intent.id,
      tenantId,
      incidentId: intent.incidentId,
      channel: intent.channel,
      severity,
      subject: `[Servitor] ${severity.toUpperCase()}: ${offline ? 'stopped reporting' : (row.metric ?? 'metric')} on ${hostLabel}`,
      text: [
        `Severity: ${severity}`,
        `Host: ${hostLabel}`,
        offline ? 'Problem: the host has stopped sending telemetry' : `Metric: ${row.metric ?? 'unknown'}`,
        offline ? `Silent for: ${row.currentValue ?? 'unknown'} seconds` : `Latest value: ${row.currentValue ?? 'unknown'}`,
        `Opened: ${new Date(row.openedAt as string).toISOString()}`,
        `Incident status: ${row.status}`,
        url ? `Open: ${url}` : null,
        '',
        'Servitor alerts are an operational aid, not hardware protection.'
      ]
        .filter((line) => line !== null)
        .join('\n'),
      url
    };

    let newlySent = 0;
    let retryable = 0;
    let lastError: string | null = null;
    const completedNow: string[] = [];
    for (const recipient of pending) {
      const started = Date.now();
      try {
        const receipt = await transport.send(message, recipient);
        newlySent += 1;
        // Recorded at once, so a later failure in this run, or another
        // dispatcher taking over, does not send to this recipient again.
        const kept = await renew(
          `, completed_recipients = completed_recipients || ARRAY[$5::text], sent_at = COALESCE(sent_at, $6::timestamptz)`,
          [recipient.key, opts.now]
        );
        await recordAttempt(client, intent, {
          outcome: 'sent',
          recipient: recipient.key,
          provider: transport.provider,
          providerMessageId: receipt.providerMessageId ?? null,
          durationMs: Date.now() - started,
          detail: 'accepted by provider'
        });
        if (!kept) return leaseLost();
        continue;
      } catch (error) {
        const err = error instanceof DeliveryError ? error : new DeliveryError(error instanceof Error ? error.message : String(error), { retryable: true });
        lastError = truncate(err.message);
        if (err.retryable) {
          retryable += 1;
        } else {
          completedNow.push(recipient.key);
          if (err.gone && recipient.kind === 'webpush') {
            await client.query('DELETE FROM webpush_subscriptions WHERE id = $1 AND tenant_id = $2', [recipient.subscriptionId, tenantId]);
          }
        }
        await recordAttempt(client, intent, {
          outcome: err.retryable ? 'retry' : 'failed',
          recipient: recipient.key,
          provider: transport.provider,
          durationMs: Date.now() - started,
          detail: lastError
        });
      }
      const renewed = await renew(
        completedNow.length ? `, completed_recipients = completed_recipients || $5::text[]` : '',
        completedNow.length ? [completedNow.splice(0)] : []
      );
      if (!renewed) return leaseLost();
    }

    const everSent = intent.sentAt !== null || newlySent > 0;
    const attemptCount = intent.attemptCount + 1;
    const counted = await client.query(
      `UPDATE notification_intents SET attempt_count = $3, updated_at = $4
       WHERE id = $1 AND tenant_id = $2 AND locked_until = $5`,
      [intent.id, tenantId, attemptCount, opts.now, lease.until]
    );
    if (!counted.rowCount) return leaseLost();

    if (retryable === 0) {
      const status = everSent ? 'sent' : 'failed';
      await finish(client, intent, lease.until, status, everSent ? (lastError ? `partial: ${lastError}` : null) : lastError, opts.now);
      return status;
    }
    if (attemptCount >= opts.maxAttempts) {
      const status = everSent ? 'sent' : 'failed';
      await finish(client, intent, lease.until, status, `retries exhausted after ${attemptCount} attempts: ${lastError ?? 'unknown'}`, opts.now);
      return status;
    }
    const next = new Date(opts.now.getTime() + backoffMs(attemptCount, opts.baseBackoffMs, opts.maxBackoffMs));
    await client.query(
      `UPDATE notification_intents SET next_attempt_at = $3, locked_until = NULL, last_error = $4, updated_at = $5
       WHERE id = $1 AND tenant_id = $2 AND locked_until = $6`,
      [intent.id, tenantId, next, lastError, opts.now, lease.until]
    );
    return 'retrying';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    // Leave the intent pending; the lease expires and it is retried.
    console.error('notification_dispatch_failed', { intentId: intent.id, error: error instanceof Error ? error.message : String(error) });
    reportError(error, 'notify', { intentId: intent.id });
    return 'retrying';
  } finally {
    client.release();
  }
}

async function finish(
  client: pg.PoolClient,
  intent: { id: string; tenantId: string },
  lease: Date,
  status: 'sent' | 'failed' | 'suppressed',
  lastError: string | null,
  now: Date
): Promise<void> {
  // Only while the lease is still ours: another dispatcher that took the
  // intent over records its own outcome.
  await client.query(
    `UPDATE notification_intents SET status = $3, locked_until = NULL, last_error = $4, updated_at = $5
     WHERE id = $1 AND tenant_id = $2 AND locked_until = $6`,
    [intent.id, intent.tenantId, status, lastError, now, lease]
  );
}

async function recordAttempt(
  client: pg.PoolClient,
  intent: { id: string; tenantId: string },
  row: {
    outcome: 'sent' | 'failed' | 'skipped' | 'retry';
    detail: string | null;
    provider: string;
    recipient?: string | null;
    providerMessageId?: string | null;
    durationMs?: number | null;
  }
): Promise<void> {
  await client.query(
    `INSERT INTO notification_attempts (intent_id, tenant_id, outcome, detail, recipient, provider, provider_message_id, duration_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      intent.id,
      intent.tenantId,
      row.outcome,
      row.detail,
      row.recipient ?? null,
      row.provider,
      row.providerMessageId ?? null,
      row.durationMs ?? null
    ]
  );
}

// --- Provider transports ---

/** Classify a nodemailer/SMTP error: 5xx permanent, 4xx temporary. */
export function classifySmtpError(error: unknown): DeliveryError {
  const e = error as { message?: string; responseCode?: number; code?: string };
  const message = truncate(`smtp: ${e.code ?? 'error'}${e.responseCode ? ` ${e.responseCode}` : ''}: ${e.message ?? String(error)}`);
  // The SMTP reply code decides first: nodemailer reports a 451 on RCPT TO
  // as EENVELOPE too, and that one is temporary.
  if (typeof e.responseCode === 'number' && e.responseCode >= 500) return new DeliveryError(message, { retryable: false });
  if (typeof e.responseCode === 'number' && e.responseCode >= 400) return new DeliveryError(message, { retryable: true });
  if (e.code === 'EENVELOPE') return new DeliveryError(message, { retryable: false });
  return new DeliveryError(message, { retryable: true });
}

export interface SmtpConfig {
  url?: string;
  host?: string;
  port?: number;
  secure?: boolean;
  user?: string;
  pass?: string;
  from: string;
  provider?: string;
}

export function smtpTransport(config: SmtpConfig): Transport {
  const timeouts = { connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000 };
  const mailer = config.url
    ? nodemailer.createTransport({ url: config.url, ...timeouts })
    : nodemailer.createTransport({
        ...timeouts,
        host: config.host,
        port: config.port ?? 587,
        secure: config.secure ?? false,
        requireTLS: !(config.secure ?? false),
        auth: config.user ? { user: config.user, pass: config.pass } : undefined
      });
  return {
    channel: 'email',
    provider: config.provider ?? 'smtp',
    async send(message, recipient) {
      if (recipient.kind !== 'email') throw new DeliveryError('email transport got a non-email recipient', { retryable: false });
      // Stable Message-ID per intent and recipient, so a re-send after a
      // crash can be recognised as the same message downstream.
      const digest = createHash('sha256').update(`${message.intentId}:${recipient.key}`).digest('hex').slice(0, 32);
      try {
        const info = await mailer.sendMail({
          from: config.from,
          to: recipient.address,
          subject: message.subject,
          text: message.text,
          messageId: `<${digest}@servitor.notification>`
        });
        const rejected = (info.rejected ?? []).map(String);
        if (rejected.length > 0) throw new DeliveryError(`smtp: recipient rejected`, { retryable: false });
        return { providerMessageId: info.messageId ?? null };
      } catch (error) {
        if (error instanceof DeliveryError) throw error;
        throw classifySmtpError(error);
      }
    }
  };
}

/** Classify a web-push error. 404/410 mean the subscription is gone. */
export function classifyWebPushError(error: unknown): DeliveryError {
  const e = error as { statusCode?: number; message?: string };
  const status = e.statusCode;
  const message = truncate(`webpush: ${status ?? 'network'}: ${e.message ?? String(error)}`);
  if (status === 404 || status === 410) return new DeliveryError(message, { retryable: false, gone: true });
  if (status === undefined || status === 429 || status >= 500) return new DeliveryError(message, { retryable: true });
  return new DeliveryError(message, { retryable: false });
}

export interface WebPushConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
  ttlSeconds?: number;
}

export function webPushTransport(config: WebPushConfig): Transport {
  return {
    channel: 'webpush',
    provider: 'webpush',
    async send(message, recipient) {
      if (recipient.kind !== 'webpush') throw new DeliveryError('webpush transport got a non-webpush recipient', { retryable: false });
      const payload = JSON.stringify({
        title: message.subject,
        body: message.text.split('\n').slice(0, 4).join('\n'),
        incidentId: message.incidentId,
        severity: message.severity,
        url: message.url
      });
      try {
        const response = await sendNotification(
          { endpoint: recipient.endpoint, keys: { p256dh: recipient.p256dh, auth: recipient.auth } },
          payload,
          {
            TTL: config.ttlSeconds ?? 3600,
            urgency: message.severity === 'critical' ? 'high' : 'normal',
            // Topic: a newer message for the same intent replaces an undelivered one.
            topic: createHash('sha256').update(message.intentId).digest('base64url').slice(0, 32),
            timeout: 10_000,
            vapidDetails: { subject: config.subject, publicKey: config.publicKey, privateKey: config.privateKey }
          }
        );
        const location = (response.headers as Record<string, string | undefined>)?.location ?? null;
        return { providerMessageId: location };
      } catch (error) {
        throw classifyWebPushError(error);
      }
    }
  };
}

/**
 * Build transports from explicit configuration. A channel is enabled only
 * when its *_ENABLED flag is true and its settings are complete; secrets
 * come from the environment (or a secret manager that populates it), never
 * from source control.
 */
export function transportsFromEnv(env: NodeJS.ProcessEnv = process.env): { transports: Transport[]; problems: string[] } {
  const transports: Transport[] = [];
  const problems: string[] = [];
  if (env.NOTIFY_EMAIL_ENABLED === 'true') {
    const from = env.NOTIFY_EMAIL_FROM;
    if (!from) problems.push('NOTIFY_EMAIL_ENABLED=true but NOTIFY_EMAIL_FROM is not set');
    else if (!env.SMTP_URL && !env.SMTP_HOST) problems.push('NOTIFY_EMAIL_ENABLED=true but neither SMTP_URL nor SMTP_HOST is set');
    else {
      transports.push(
        smtpTransport({
          url: env.SMTP_URL,
          host: env.SMTP_HOST,
          port: env.SMTP_PORT ? Number(env.SMTP_PORT) : undefined,
          secure: env.SMTP_SECURE === 'true',
          user: env.SMTP_USER,
          pass: env.SMTP_PASS,
          from,
          provider: env.NOTIFY_EMAIL_PROVIDER_LABEL || 'smtp'
        })
      );
    }
  }
  if (env.NOTIFY_WEBPUSH_ENABLED === 'true') {
    const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT } = env;
    if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !VAPID_SUBJECT) {
      problems.push('NOTIFY_WEBPUSH_ENABLED=true but VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT are not all set');
    } else {
      transports.push(webPushTransport({ publicKey: VAPID_PUBLIC_KEY, privateKey: VAPID_PRIVATE_KEY, subject: VAPID_SUBJECT }));
    }
  }
  return { transports, problems };
}

/**
 * Runs dispatchDue on demand (kick) and on an interval, never two at once
 * in this process. Cross-process safety comes from the row leases.
 */
export class Dispatcher {
  private running = false;
  private again = false;
  private timer: NodeJS.Timeout | null = null;
  private current: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly db: Db,
    private readonly transports: Transport[],
    private readonly options: DispatchOptions = {}
  ) {}

  get enabled(): boolean {
    return this.transports.length > 0;
  }

  get channels(): Channel[] {
    return this.transports.map((t) => t.channel);
  }

  kick(): void {
    if (!this.enabled || this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.current = (async () => {
      try {
        do {
          this.again = false;
          let r: DispatchResult;
          do {
            r = await dispatchDue(this.db, this.transports, { ...this.options, now: new Date() });
            if (r.claimed > 0) console.log('notification_dispatch', JSON.stringify(r));
          } while (!this.stopped && r.claimed >= (this.options.batchSize ?? 25));
        } while (this.again && !this.stopped);
      } catch (error) {
        console.error('notification_dispatch_error', error instanceof Error ? error.message : String(error));
        reportError(error, 'notify');
      } finally {
        this.running = false;
      }
    })();
  }

  start(intervalMs: number): void {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => this.kick(), intervalMs);
    this.timer.unref();
    this.kick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Stops for good, letting the batch in progress finish so no recipient is
   * left half sent. Intents not yet claimed stay pending for the next start.
   */
  async drain(): Promise<void> {
    this.stop();
    this.stopped = true;
    await this.current;
  }
}
