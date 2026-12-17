import 'dotenv/config';
import './config.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createClient } from 'redis';
import { z } from 'zod';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  ENROLLMENT_TOKEN_TTL_SECONDS,
  LOCAL_DEV_TENANT_ID,
  devSharedTokenAllowed,
  devSharedTokenWarning,
  hashPasswordAsync,
  hasRole,
  isRole,
  matchesHash,
  normalizeEmail,
  randomToken,
  sha256Hex,
  signJwt,
  verifyJwt,
  verifyPasswordAsync,
  type Role
} from './auth.js';
import { pool as defaultPool } from './store.js';
import { finalErrorHandler } from './errors.js';
import { createIngestMetrics, requestIdFrom, telemetryResult } from './metrics.js';
import { flushErrors, reportError, withMonitor } from './observability.js';
import { onShutdownSignal, shutdown } from './shutdown.js';
import {
  evaluateTenant,
  healthState,
  MAX_FUTURE_SKEW_MS,
  MAX_SAMPLE_AGE_MS,
  OFFLINE_AFTER_MS,
  SENSOR_WINDOW_MS,
  STALE_AFTER_MS,
  type HealthState
} from './evaluate.js';
import { Dispatcher, dispatchOptionsFromEnv, transportsFromEnv } from './notify.js';
import {
  LIFECYCLE_LOCK_KEY,
  effectiveRetention,
  retentionDefaultsFromEnv,
  runDueTenantDeletions,
  runRetention,
  runRetentionForAllTenants,
  withAdvisoryLock,
  type RetentionDefaults
} from './lifecycle.js';
import { scheduleOfflineHostChecks } from './offline.js';
import type pg from 'pg';

type Db = Pick<pg.Pool, 'connect' | 'query'>;

interface Membership {
  tenantId: string;
  role: Role;
}

interface AuthenticatedUser {
  id: string;
  email: string;
  memberships: Membership[];
}

type AuthedRequest = Request & { user?: AuthenticatedUser };

// UUIDs are compared as strings after parsing (a credential's host against
// a batch's, a membership's tenant against the URL's), while PostgreSQL
// always returns them in lower case. Normalise input the same way, so an
// id written in upper case (as macOS uuidgen prints it) is the same id.
const uuidSchema = z
  .string()
  .uuid()
  .transform((value) => value.toLowerCase());
const tenantIdSchema = uuidSchema;

function getJwtSecret(): string {
  const configured = process.env.JWT_SECRET;
  if (configured) return configured;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET is required in production');
  }
  console.warn('WARNING: JWT_SECRET is not set; using an ephemeral development secret. Set JWT_SECRET for any shared environment.');
  return randomBytes(32).toString('base64url');
}

async function audit(
  client: pg.PoolClient,
  event: { tenantId: string; actorId?: string | null; action: string; subjectType: string; subjectId: string; details?: Record<string, unknown> }
): Promise<void> {
  await client.query(
    `INSERT INTO audit_events (tenant_id, actor_id, action, subject_type, subject_id, details)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [event.tenantId, event.actorId ?? null, event.action, event.subjectType, event.subjectId, JSON.stringify(event.details ?? {})]
  );
}

function setTenant(client: pg.PoolClient, tenantId: string): Promise<unknown> {
  return client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', tenantId]);
}

function asyncHandler(
  fn: (req: AuthedRequest, res: Response) => Promise<void>
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    fn(req as AuthedRequest, res).catch(next);
  };
}

const METRIC_RULES = {
  temperature_c: { unit: 'celsius', min: -100, max: 250 },
  cpu_percent: { unit: 'percent', min: 0, max: 100 },
  memory_percent: { unit: 'percent', min: 0, max: 100 }
} as const;
const METRIC_NAMES = Object.keys(METRIC_RULES);
const metric = z
  .object({
    name: z.enum(['temperature_c', 'cpu_percent', 'memory_percent']),
    value: z.number().finite(),
    unit: z.enum(['celsius', 'percent']),
    source: z.string().min(1).max(100).optional(),
    observedAt: z.string().datetime({ offset: true })
  })
  .superRefine((sample, ctx) => {
    const rule = METRIC_RULES[sample.name];
    if (sample.unit !== rule.unit) {
      ctx.addIssue({ code: 'custom', path: ['unit'], message: `unit must be ${rule.unit} for ${sample.name}` });
    }
    if (sample.value < rule.min || sample.value > rule.max) {
      ctx.addIssue({ code: 'custom', path: ['value'], message: `value must be between ${rule.min} and ${rule.max}` });
    }
  });

/** True when a sample timestamp is inside the window the API accepts. */
function observedAtAcceptable(observedAt: string, nowMs = Date.now()): boolean {
  const at = Date.parse(observedAt);
  return Number.isFinite(at) && at <= nowMs + MAX_FUTURE_SKEW_MS && at >= nowMs - MAX_SAMPLE_AGE_MS;
}

// Upper bound of refresh tokens (sessions) a user may hold at once; older
// ones are revoked when a new one is issued, so the table cannot grow
// without bound per account.
const MAX_ACTIVE_REFRESH_TOKENS = 10;

// Server-sent fleet streams are long-lived and each one polls the database;
// cap them per user and per process.
const MAX_STREAMS_PER_USER = 5;
const FLEET_STREAM_INTERVAL_MS = 5000;

let dummyPasswordHash: Promise<string> | null = null;
/** Hash compared against when the user does not exist (computed once). */
function getDummyPasswordHash(): Promise<string> {
  dummyPasswordHash ??= hashPasswordAsync(randomBytes(32).toString('base64url'));
  return dummyPasswordHash;
}
function makeBatchSchema(maxBatch: number) {
  return z.object({
    hostId: uuidSchema,
    agentVersion: z.string().min(1).max(40),
    sequence: z.number().int().nonnegative(),
    batchId: uuidSchema,
    metrics: z.array(metric).min(1).max(maxBatch)
  });
}

const registerSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(200),
  tenantId: uuidSchema.optional(),
  tenantName: z.string().min(1).max(200).optional(),
  role: z.enum(['tenant_admin', 'analyst', 'read_only_manager']).optional()
});
const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(200)
});
const refreshSchema = z.object({ refreshToken: z.string().min(1).max(512) });
const enrollmentCreateSchema = z.object({
  tenantId: tenantIdSchema,
  hostId: uuidSchema
});
// A host's display name, from the agent's hostname or set by an admin. It
// is shown in the dashboard, CSV exports and alert emails, so control
// characters (line breaks included) are refused.
const hostNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), 'host name must not contain control characters');
const enrollSchema = z.object({
  enrollmentToken: z.string().min(1).max(512),
  hostId: uuidSchema,
  agentVersion: z.string().min(1).max(40).optional(),
  // Optional, and ignored when unusable: an odd hostname must not stop an
  // agent from enrolling.
  hostname: z.unknown().optional()
});
const tenantBodySchema = z.object({ tenantId: tenantIdSchema });
const createUserSchema = z.object({
  tenantId: tenantIdSchema,
  email: z.string().email().max(254),
  password: z.string().min(8).max(200),
  role: z.enum(['tenant_admin', 'analyst', 'read_only_manager'])
});

// --- Issue #8: dashboard / incident workflow ---

const policyFields = {
  name: z.string().min(1).max(200),
  metric: z.enum(['temperature_c', 'cpu_percent', 'memory_percent']),
  warningThreshold: z.number().finite(),
  criticalThreshold: z.number().finite(),
  sustainedSeconds: z.number().int().min(0).max(86400),
  hysteresis: z.number().finite().min(0),
  enabled: z.boolean()
};
const policySchema = z.object({
  ...policyFields,
  sustainedSeconds: policyFields.sustainedSeconds.default(0),
  hysteresis: policyFields.hysteresis.default(0),
  enabled: policyFields.enabled.default(true)
});
// Built from the fields without defaults: zod fills a .default() even inside
// .partial(), which would silently reset fields a PATCH did not name.
const policyPatchSchema = z.object(policyFields).partial();
const assignSchema = z.object({ userId: uuidSchema });
const noteSchema = z.object({ body: z.string().min(1).max(4000) });
const severitySchema = z.object({ severity: z.enum(['warning', 'critical']) });

function policyValid(p: {
  warningThreshold: number;
  criticalThreshold: number;
  hysteresis: number;
}): boolean {
  return (
    p.warningThreshold < p.criticalThreshold &&
    p.hysteresis < p.criticalThreshold - p.warningThreshold
  );
}

interface LatestMetric {
  value: number;
  observedAt: string;
}
interface FleetHost {
  id: string;
  name: string | null;
  agentVersion: string;
  lastSeenAt: string;
  health: HealthState;
  sensors: Record<string, boolean>;
  latest: Record<string, LatestMetric>;
}

/** Fleet snapshot: one entry per host with latest values and health state. */
async function fleetSnapshot(
  db: Db,
  tenantId: string,
  now = new Date()
): Promise<{ tenantId: string; generatedAt: string; counts: Record<string, number>; hosts: FleetHost[] }> {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await setTenant(client, tenantId);
    const hosts = await client.query(
      `SELECT id, name, agent_version AS "agentVersion", last_seen_at AS "lastSeenAt"
       FROM hosts WHERE tenant_id = $1 ORDER BY last_seen_at DESC`,
      [tenantId]
    );
    const windowStart = new Date(now.getTime() - SENSOR_WINDOW_MS);
    const seen = await client.query(
      `SELECT host_id AS "hostId", name FROM metric_samples
       WHERE tenant_id = $1 AND observed_at >= $2 GROUP BY host_id, name`,
      [tenantId, windowStart]
    );
    // One index probe per host and metric (samples_host_metric_time_idx)
    // rather than sorting the tenant's whole sample history.
    const latest = await client.query(
      `SELECT h.id AS "hostId", m.name, s.value, s.observed_at AS "observedAt"
       FROM hosts h
       CROSS JOIN unnest($2::text[]) AS m(name)
       CROSS JOIN LATERAL (
         SELECT value, observed_at FROM metric_samples
         WHERE tenant_id = $1 AND host_id = h.id AND name = m.name
         ORDER BY observed_at DESC LIMIT 1
       ) s
       WHERE h.tenant_id = $1`,
      [tenantId, METRIC_NAMES]
    );
    await client.query('COMMIT');

    const seenByHost = new Map<string, Set<string>>();
    for (const row of seen.rows as { hostId: string; name: string }[]) {
      const set = seenByHost.get(row.hostId) ?? new Set<string>();
      set.add(row.name);
      seenByHost.set(row.hostId, set);
    }
    const latestByHost = new Map<string, { latest: Record<string, LatestMetric>; newest: Date | null }>();
    for (const row of latest.rows as { hostId: string; name: string; value: number; observedAt: string }[]) {
      const entry = latestByHost.get(row.hostId) ?? { latest: {}, newest: null };
      entry.latest[row.name] = { value: row.value, observedAt: row.observedAt };
      const at = new Date(row.observedAt);
      if (!entry.newest || at > entry.newest) entry.newest = at;
      latestByHost.set(row.hostId, entry);
    }

    const counts: Record<string, number> = { total: 0, healthy: 0, stale: 0, offline: 0, sensor_missing: 0 };
    const out: FleetHost[] = [];
    for (const h of hosts.rows as { id: string; name: string | null; agentVersion: string; lastSeenAt: string }[]) {
      const sensors = seenByHost.get(h.id) ?? new Set<string>();
      const latestEntry = latestByHost.get(h.id);
      const health = healthState(
        new Date(h.lastSeenAt),
        latestEntry?.newest ?? null,
        sensors.has('temperature_c'),
        now
      );
      counts.total += 1;
      counts[health] += 1;
      out.push({
        id: h.id,
        name: h.name,
        agentVersion: h.agentVersion,
        lastSeenAt: new Date(h.lastSeenAt).toISOString(),
        health,
        sensors: {
          temperature_c: sensors.has('temperature_c'),
          cpu_percent: sensors.has('cpu_percent'),
          memory_percent: sensors.has('memory_percent')
        },
        latest: latestEntry?.latest ?? {}
      });
    }
    return { tenantId, generatedAt: now.toISOString(), counts, hosts: out };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// --- Host metric history (time-bucketed, for charts) ---

/** Bucket widths a chart can use, smallest first. */
const HISTORY_BUCKETS_SECONDS = [60, 300, 900, 1800, 3600, 10800, 21600, 43200, 86400] as const;
/** Upper bound on points per response, whatever the range and bucket. */
export const MAX_HISTORY_POINTS = 1000;
/** Points aimed for when the client gives no bucket. */
const DEFAULT_HISTORY_POINTS = 240;
/** Longest range one request may cover (a little over the 90-day default retention). */
const MAX_HISTORY_RANGE_MS = 93 * 24 * 3600 * 1000;
const DEFAULT_HISTORY_RANGE_MS = 24 * 3600 * 1000;

const historyQuerySchema = z.object({
  metric: z.enum(['temperature_c', 'cpu_percent', 'memory_percent']),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  bucket: z.coerce.number().int().min(60).max(86400).optional()
});

export type HistoryWindow = { from: Date; to: Date; bucketSeconds: number } | { error: string };

/**
 * Resolves the time window and bucket width of a history request. Without
 * `to` the window ends now; without `from` it covers the 24 hours before
 * `to`. Without `bucket`, the smallest standard width that keeps the
 * response at or under DEFAULT_HISTORY_POINTS is chosen.
 */
export function historyWindow(q: { from?: string; to?: string; bucket?: number }, nowMs: number): HistoryWindow {
  const to = q.to ? new Date(q.to) : new Date(nowMs);
  const from = q.from ? new Date(q.from) : new Date(to.getTime() - DEFAULT_HISTORY_RANGE_MS);
  const rangeMs = to.getTime() - from.getTime();
  if (rangeMs <= 0) return { error: 'invalid_range' };
  if (rangeMs > MAX_HISTORY_RANGE_MS) return { error: 'range_too_long' };
  const rangeSeconds = rangeMs / 1000;
  if (q.bucket !== undefined) {
    if (Math.ceil(rangeSeconds / q.bucket) > MAX_HISTORY_POINTS) return { error: 'too_many_points' };
    return { from, to, bucketSeconds: q.bucket };
  }
  const wanted = rangeSeconds / DEFAULT_HISTORY_POINTS;
  const bucketSeconds = HISTORY_BUCKETS_SECONDS.find((b) => b >= wanted) ?? HISTORY_BUCKETS_SECONDS.at(-1)!;
  return { from, to, bucketSeconds };
}

/**
 * Express "trust proxy" setting from TRUST_PROXY: the number of reverse
 * proxies in front of the API (1 behind the production Caddy edge). Unset or
 * 0 trusts none, so a client cannot spoof its address with X-Forwarded-For
 * when the API is reached directly. Behind a proxy it must be set, or every
 * client shares the proxy's address and its rate-limit budget.
 */
export function trustProxyFromEnv(value: string | undefined): number {
  if (value === undefined || value.trim() === '') return 0;
  const hops = Number(value);
  if (!Number.isInteger(hops) || hops < 0 || hops > 10) {
    throw new Error(`TRUST_PROXY must be a whole number of proxy hops from 0 to 10, got "${value}"`);
  }
  return hops;
}

export interface CreateAppOptions {
  jwtSecret?: string;
  /** Reverse proxy hops to trust for the client address; see trustProxyFromEnv. */
  trustProxy?: number;
  /** Notification dispatcher; kicked after telemetry evaluation. */
  dispatcher?: { kick(): void; readonly enabled: boolean; readonly channels: string[] };
  retentionDefaults?: RetentionDefaults;
  /** Bearer token for GET /metrics. When unset, /metrics returns 404. */
  metricsToken?: string;
  /** Grace period before a tenant deletion request is executed. */
  tenantDeletionGraceDays?: number;
  vapidPublicKey?: string;
}

export function createApp(db: Db = defaultPool, options: CreateAppOptions = {}): express.Express {
  const jwtSecret = options.jwtSecret ?? getJwtSecret();
  const app = express();
  const redis = createClient({ url: process.env.REDIS_URL });
  // The client reconnects by itself, emitting 'error' on every failed
  // attempt. Without a listener the first one would crash the process; log
  // and report once per outage, and note when the connection is back.
  let redisFailing = false;
  redis.on('error', (error: Error) => {
    if (redisFailing) return;
    redisFailing = true;
    console.error('redis_connection_error', error.message);
    reportError(error, 'redis');
  });
  redis.on('ready', () => {
    if (!redisFailing) return;
    redisFailing = false;
    console.log('redis_connection_recovered');
  });
  const batchSchema = makeBatchSchema(Number(process.env.MAX_BATCH_SIZE ?? 250));
  const dispatcher = options.dispatcher;
  const retentionDefaults = options.retentionDefaults ?? retentionDefaultsFromEnv();
  const metricsToken = options.metricsToken ?? process.env.METRICS_TOKEN;
  const deletionGraceDays = options.tenantDeletionGraceDays ?? (Number(process.env.TENANT_DELETION_GRACE_DAYS) || 30);
  const vapidPublicKey = options.vapidPublicKey ?? process.env.VAPID_PUBLIC_KEY;

  app.disable('x-powered-by');
  app.set('trust proxy', options.trustProxy ?? trustProxyFromEnv(process.env.TRUST_PROXY));
  // Every response carries a request id, also echoed in error logs, so a
  // client report or a proxy log line can be matched to the API's own log.
  app.use((req, res, next) => {
    const requestId = requestIdFrom(req.header('x-request-id'), randomUUID);
    res.locals.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    next();
  });
  app.use(express.json({ limit: '256kb', strict: true }));
  app.set('redis', redis);
  // Called once on shutdown: ends live streams with an "end" event, starts
  // no new alert evaluations, and waits for the ones running.
  app.set('drain', async (): Promise<void> => {
    evaluationsStopped = true;
    for (const end of [...streamEnders]) end('server_shutdown');
    await Promise.allSettled([...evaluationsInFlight]);
  });
  const ingestMetrics = createIngestMetrics();

  const devWarning = devSharedTokenWarning();
  if (devWarning) console.warn(devWarning);

  // Open fleet streams, per user and in total (see MAX_STREAMS_PER_USER),
  // and a way to end each one cleanly when the server stops.
  const streamsByUser = new Map<string, number>();
  let streamsTotal = 0;
  const streamEnders = new Set<(reason: string) => void>();
  const maxStreamsTotal = Number(process.env.MAX_FLEET_STREAMS ?? 500);

  // Alert evaluation after ingest is coalesced: at most one run per tenant
  // at a time (a tenant that receives more telemetry meanwhile is queued
  // once, not once per batch), and at most maxConcurrentEvaluations runs in
  // total, so a burst of batches cannot exhaust the database pool.
  const maxConcurrentEvaluations = Math.max(1, Number(process.env.MAX_CONCURRENT_EVALUATIONS ?? 2));
  const evaluationQueued = new Set<string>();
  const evaluationRunning = new Set<string>();
  const evaluationsInFlight = new Set<Promise<void>>();
  let evaluationsStopped = false;
  function drainEvaluations(): void {
    if (evaluationsStopped) return;
    for (const tenantId of evaluationQueued) {
      if (evaluationRunning.size >= maxConcurrentEvaluations) return;
      if (evaluationRunning.has(tenantId)) continue;
      evaluationQueued.delete(tenantId);
      evaluationRunning.add(tenantId);
      const run: Promise<void> = evaluateTenant(db, tenantId)
        .then((result) => {
          // Deliver new or escalated incidents now rather than on the next tick.
          if (result.incidentsOpened + result.incidentsEscalated > 0) dispatcher?.kick();
        })
        .catch((error: unknown) => {
          console.error('evaluation_failed', error);
          reportError(error, 'evaluate', { tenantId });
        })
        .finally(() => {
          evaluationRunning.delete(tenantId);
          evaluationsInFlight.delete(run);
          drainEvaluations();
        });
      evaluationsInFlight.add(run);
    }
  }
  function scheduleEvaluation(tenantId: string): void {
    evaluationQueued.add(tenantId);
    drainEvaluations();
  }

  // --- User authentication ---

  function parseBearer(req: Request): string | null {
    return req.header('authorization')?.replace(/^Bearer\s+/i, '') ?? null;
  }

  async function loadUser(req: AuthedRequest): Promise<AuthenticatedUser | null> {
    const token = parseBearer(req);
    if (!token) return null;
    const payload = verifyJwt(token, jwtSecret);
    if (!payload) return null;
    const client = await db.connect();
    try {
      const memberships = await client.query(
        `SELECT tenant_id AS "tenantId", role FROM tenant_memberships WHERE user_id = $1`,
        [payload.sub]
      );
      return {
        id: payload.sub,
        email: payload.email,
        memberships: memberships.rows.map((r) => ({ tenantId: r.tenantId as string, role: r.role as Role }))
      };
    } finally {
      client.release();
    }
  }

  /** Authenticate a JWT and attach req.user; 401 when missing/invalid. */
  async function authenticateUser(req: AuthedRequest, res: Response): Promise<AuthenticatedUser | null> {
    const user = await loadUser(req);
    if (!user) {
      res.status(401).json({ error: 'unauthorized' });
      return null;
    }
    req.user = user;
    return user;
  }

  /**
   * Require a membership for `tenantId` with at least `minRole`.
   * 401 when unauthenticated, 403 when the tenant is not in the caller's
   * memberships (cross-tenant access is audit-logged by the caller).
   */
  async function requireTenant(
    req: AuthedRequest,
    res: Response,
    tenantId: string,
    minRole: Role
  ): Promise<AuthenticatedUser | null> {
    const user = await authenticateUser(req, res);
    if (!user) return null;
    const membership = user.memberships.find((m) => m.tenantId === tenantId);
    if (!membership || !hasRole(membership.role, minRole)) {
      const client = await db.connect();
      try {
        // Audit only when the tenant exists (audit_events.tenant_id is a
        // foreign key); a denial for an unknown tenant is still a 403.
        const exists = await client.query('SELECT 1 FROM tenants WHERE id = $1', [tenantId]);
        if (exists.rowCount) {
          await audit(client, {
            tenantId,
            actorId: user.id,
            action: 'access_denied',
            subjectType: 'tenant',
            subjectId: tenantId,
            details: { requiredRole: minRole }
          });
        }
      } finally {
        client.release();
      }
      res.status(403).json({ error: 'forbidden' });
      return null;
    }
    return user;
  }

  /**
   * Tenant that owns a host id, or null when the host does not exist yet.
   * Must run before setTenant() in the transaction: once app.tenant_id is
   * set, row-level security hides other tenants' hosts.
   */
  async function hostOwner(client: pg.PoolClient, hostId: string): Promise<string | null> {
    const found = await client.query('SELECT tenant_id AS "tenantId" FROM hosts WHERE id = $1', [hostId]);
    return found.rowCount ? (found.rows[0].tenantId as string) : null;
  }

  /** Current (not cached) check that a user still holds `minRole` in a tenant. */
  async function stillAuthorized(userId: string, tenantId: string, minRole: Role): Promise<boolean> {
    const found = await db.query('SELECT role FROM tenant_memberships WHERE user_id = $1 AND tenant_id = $2', [
      userId,
      tenantId
    ]);
    const role = found.rows[0]?.role as unknown;
    return isRole(role) && hasRole(role, minRole);
  }

  const authLimiter = () =>
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 50,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'too_many_requests' }
    });

  async function issueTokens(client: pg.PoolClient, userId: string, email: string) {
    const accessToken = signJwt(userId, email, jwtSecret);
    const refreshToken = randomToken();
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000);
    // Bound stored sessions per user: drop dead tokens, and revoke the
    // oldest active ones so at most MAX_ACTIVE_REFRESH_TOKENS remain.
    await client.query(
      `DELETE FROM refresh_tokens WHERE user_id = $1 AND (expires_at <= now() OR revoked_at IS NOT NULL)`,
      [userId]
    );
    await client.query(
      `UPDATE refresh_tokens SET revoked_at = now()
       WHERE id IN (
         SELECT id FROM refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL
         ORDER BY created_at DESC OFFSET $2
       )`,
      [userId, MAX_ACTIVE_REFRESH_TOKENS - 1]
    );
    await client.query(
      `INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
      [userId, sha256Hex(refreshToken), expiresAt]
    );
    return { accessToken, refreshToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS };
  }

  // --- Health / readiness ---

  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get(
    '/ready',
    rateLimit({
      windowMs: 60 * 1000,
      limit: 600,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'too_many_requests' }
    }),
    async (_req, res) => {
      try {
        await db.query('SELECT 1');
        if (!redis.isReady) throw new Error('Redis is not ready');
        res.json({ status: 'ready' });
      } catch {
        res.status(503).json({ status: 'not_ready' });
      }
    }
  );

  // --- User auth endpoints ---

  app.post(
    '/v1/auth/register',
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 50,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'too_many_requests' }
    }),
    async (req, res) => {
      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload', details: parsed.error.flatten() });
        return;
      }
      const { password, tenantId, tenantName, role } = parsed.data;
      const email = normalizeEmail(parsed.data.email);
      const passwordHash = await hashPasswordAsync(password);
      const client = await db.connect();
      try {
        // Serialize bootstrap: without the lock two concurrent first
        // registrations could both become tenant_admin.
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['servitor:bootstrap']);
        const userCount = await client.query('SELECT count(*)::int AS n FROM users');
        if (userCount.rows[0].n === 0) {
          // Bootstrap: the first user becomes tenant_admin of a new tenant.
          const tenant = await client.query(
            'INSERT INTO tenants (name) VALUES ($1) RETURNING id',
            [tenantName ?? 'Default tenant']
          );
          const newTenantId = tenant.rows[0].id as string;
          const user = await client.query(
            'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
            [email, passwordHash]
          );
          await client.query(
            'INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)',
            [newTenantId, user.rows[0].id, 'tenant_admin']
          );
          const tokens = await issueTokens(client, user.rows[0].id as string, email);
          await client.query('COMMIT');
          res.status(201).json({
            user: { id: user.rows[0].id, email: user.rows[0].email },
            tenantId: newTenantId,
            ...tokens
          });
          return;
        }
        await client.query('ROLLBACK');
        // Registration is closed once users exist; a tenant_admin may add
        // users to their own tenant instead.
        if (!tenantId) {
          res.status(403).json({ error: 'registration_closed' });
          return;
        }
        const admin = await requireTenant(req as AuthedRequest, res, tenantId, 'tenant_admin');
        if (!admin) return;
        await client.query('BEGIN');
        let user = await client.query('SELECT id, email FROM users WHERE lower(email) = $1 LIMIT 1', [email]);
        if (user.rowCount === 0) {
          user = await client.query(
            'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
            [email, passwordHash]
          );
        } else {
          // Never attach an existing account to a tenant on an admin's say
          // so: the account holder has not authenticated or consented, and
          // the supplied password would be silently ignored.
          await client.query('ROLLBACK');
          res.status(409).json({ error: 'user_exists' });
          return;
        }
        const userId = user.rows[0].id as string;
        await client.query(
          `INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id, user_id) DO NOTHING`,
          [tenantId, userId, role ?? 'analyst']
        );
        await audit(client, {
          tenantId,
          actorId: admin.id,
          action: 'user_created',
          subjectType: 'user',
          subjectId: userId,
          details: { role: role ?? 'analyst' }
        });
        await client.query('COMMIT');
        res.status(201).json({ user: { id: userId, email: user.rows[0].email }, tenantId });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
  );

  app.post(
    '/v1/auth/login',
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 50,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'too_many_requests' }
    }),
    asyncHandler(async (req, res) => {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload', details: parsed.error.flatten() });
        return;
      }
      const { password } = parsed.data;
      // Verify the password before taking a pool connection, and off the
      // event loop (async scrypt): slow hashing must neither block other
      // requests nor pin database connections. When the user does not
      // exist, verify against a dummy hash computed once, so the timing
      // does not reveal whether the email is registered.
      // Older accounts may be stored with capitals; if two differ only in
      // case, the one spelled exactly as typed wins, then the oldest.
      const found = await db.query(
        `SELECT id, email, password_hash FROM users WHERE lower(email) = $1
         ORDER BY (email = $2) DESC, created_at LIMIT 1`,
        [normalizeEmail(parsed.data.email), parsed.data.email]
      );
      const storedHash = found.rowCount ? (found.rows[0].password_hash as string) : await getDummyPasswordHash();
      const passwordOk = await verifyPasswordAsync(password, storedHash);
      if (!found.rowCount || !passwordOk) {
        res.status(401).json({ error: 'invalid_credentials' });
        return;
      }
      const userId = found.rows[0].id as string;
      const email = found.rows[0].email as string;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const tokens = await issueTokens(client, userId, email);
        const memberships = await client.query(
          'SELECT tenant_id FROM tenant_memberships WHERE user_id = $1 LIMIT 1',
          [userId]
        );
        if (memberships.rowCount) {
          await audit(client, {
            tenantId: memberships.rows[0].tenant_id as string,
            actorId: userId,
            action: 'login',
            subjectType: 'user',
            subjectId: userId
          });
        }
        await client.query('COMMIT');
        res.json({ user: { id: userId, email }, ...tokens });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.post(
    '/v1/auth/refresh',
    authLimiter(),
    asyncHandler(async (req, res) => {
      const parsed = refreshSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload', details: parsed.error.flatten() });
        return;
      }
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const found = await client.query(
          `SELECT id, user_id AS "userId", expires_at AS "expiresAt", revoked_at AS "revokedAt"
           FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE`,
          [sha256Hex(parsed.data.refreshToken)]
        );
        if (
          !found.rowCount ||
          found.rows[0].revokedAt ||
          new Date(found.rows[0].expiresAt as string) <= new Date()
        ) {
          await client.query('ROLLBACK');
          res.status(401).json({ error: 'invalid_refresh_token' });
          return;
        }
        await client.query('UPDATE refresh_tokens SET revoked_at = now() WHERE id = $1', [found.rows[0].id]);
        const user = await client.query('SELECT id, email FROM users WHERE id = $1', [found.rows[0].userId]);
        const tokens = await issueTokens(client, user.rows[0].id as string, user.rows[0].email as string);
        await client.query('COMMIT');
        res.json({ user: { id: user.rows[0].id, email: user.rows[0].email }, ...tokens });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.post(
    '/v1/auth/logout',
    authLimiter(),
    asyncHandler(async (req, res) => {
      const parsed = refreshSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload', details: parsed.error.flatten() });
        return;
      }
      await db.query('UPDATE refresh_tokens SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL', [
        sha256Hex(parsed.data.refreshToken)
      ]);
      res.json({ revoked: true });
    })
  );

  // The signed-in user and the tenants they belong to, so a client (the web
  // dashboard) can pick a tenant after login without knowing its id.
  app.get(
    '/v1/me',
    asyncHandler(async (req, res) => {
      const user = await authenticateUser(req, res);
      if (!user) return;
      const tenantIds = user.memberships.map((m) => m.tenantId);
      const tenants = tenantIds.length
        ? await db.query(
            `SELECT id, name FROM tenants WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL ORDER BY name, id`,
            [tenantIds]
          )
        : { rows: [] as { id: string; name: string }[] };
      const roleByTenant = new Map(user.memberships.map((m) => [m.tenantId, m.role]));
      res.json({
        user: { id: user.id, email: user.email },
        tenants: (tenants.rows as { id: string; name: string }[]).map((t) => ({
          id: t.id,
          name: t.name,
          role: roleByTenant.get(t.id)
        }))
      });
    })
  );

  // --- Admin: users, enrollments, agent credentials ---

  app.post(
    '/v1/admin/users',
    asyncHandler(async (req, res) => {
      const parsed = createUserSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload', details: parsed.error.flatten() });
        return;
      }
      const { tenantId, password, role } = parsed.data;
      const email = normalizeEmail(parsed.data.email);
      const admin = await requireTenant(req, res, tenantId, 'tenant_admin');
      if (!admin) return;
      const passwordHash = await hashPasswordAsync(password);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        let user = await client.query('SELECT id, email FROM users WHERE lower(email) = $1 LIMIT 1', [email]);
        if (user.rowCount === 0) {
          user = await client.query(
            'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
            [email, passwordHash]
          );
        } else {
          // An existing account may only have its role changed here when it
          // is already a member of this tenant. Linking an account that
          // belongs to someone else (another tenant) would grant it access
          // without the holder authenticating, and the supplied password
          // would be silently ignored.
          const member = await client.query(
            'SELECT 1 FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2',
            [tenantId, user.rows[0].id]
          );
          if (member.rowCount === 0) {
            await client.query('ROLLBACK');
            res.status(409).json({ error: 'user_exists' });
            return;
          }
        }
        const userId = user.rows[0].id as string;
        await client.query(
          `INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
          [tenantId, userId, role]
        );
        await audit(client, {
          tenantId,
          actorId: admin.id,
          action: 'user_created',
          subjectType: 'user',
          subjectId: userId,
          details: { role }
        });
        await client.query('COMMIT');
        res.status(201).json({ user: { id: userId, email: user.rows[0].email }, tenantId, role });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.post(
    '/v1/admin/enrollments',
    asyncHandler(async (req, res) => {
      const parsed = enrollmentCreateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload', details: parsed.error.flatten() });
        return;
      }
      const { tenantId, hostId } = parsed.data;
      const admin = await requireTenant(req, res, tenantId, 'tenant_admin');
      if (!admin) return;
      const token = randomToken();
      const expiresAt = new Date(Date.now() + ENROLLMENT_TOKEN_TTL_SECONDS * 1000);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const owner = await hostOwner(client, hostId);
        if (owner && owner !== tenantId) {
          await client.query('ROLLBACK');
          res.status(409).json({ error: 'host_unavailable' });
          return;
        }
        await setTenant(client, tenantId);
        const created = await client.query(
          `INSERT INTO enrollment_tokens (tenant_id, host_id, token_hash, expires_at, created_by)
           VALUES ($1, $2, $3, $4, $5) RETURNING id`,
          [tenantId, hostId, sha256Hex(token), expiresAt, admin.id]
        );
        await audit(client, {
          tenantId,
          actorId: admin.id,
          action: 'enrollment_created',
          subjectType: 'enrollment',
          subjectId: created.rows[0].id as string,
          details: { hostId }
        });
        await client.query('COMMIT');
        // The token is returned once only; only its hash is stored.
        res.status(201).json({
          enrollmentId: created.rows[0].id,
          tenantId,
          hostId,
          enrollmentToken: token,
          expiresAt: expiresAt.toISOString()
        });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.post(
    '/v1/agents/enroll',
    asyncHandler(async (req, res) => {
      const parsed = enrollSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload', details: parsed.error.flatten() });
        return;
      }
      const { enrollmentToken, hostId, agentVersion } = parsed.data;
      const reportedName = hostNameSchema.safeParse(parsed.data.hostname);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const found = await client.query(
          `SELECT id, tenant_id AS "tenantId", host_id AS "hostId", expires_at AS "expiresAt", used_at AS "usedAt"
           FROM enrollment_tokens WHERE token_hash = $1 FOR UPDATE`,
          [sha256Hex(enrollmentToken)]
        );
        if (!found.rowCount) {
          await client.query('ROLLBACK');
          res.status(401).json({ error: 'invalid_enrollment' });
          return;
        }
        const enrollment = found.rows[0];
        if (enrollment.usedAt) {
          await client.query('ROLLBACK');
          res.status(401).json({ error: 'enrollment_already_used' });
          return;
        }
        if (new Date(enrollment.expiresAt as string) <= new Date()) {
          await client.query('ROLLBACK');
          res.status(401).json({ error: 'enrollment_expired' });
          return;
        }
        // Tokens are always bound to one host: a token without a host (or for
        // another host) cannot be used to pick an arbitrary host id.
        if (!enrollment.hostId || enrollment.hostId !== hostId) {
          // Roll back first: an audit row written inside the transaction
          // would be rolled back with it and the attempt would leave no trace.
          await client.query('ROLLBACK');
          await audit(client, {
            tenantId: enrollment.tenantId as string,
            action: 'enrollment_host_mismatch',
            subjectType: 'enrollment',
            subjectId: enrollment.id as string,
            details: { hostId }
          });
          res.status(403).json({ error: 'enrollment_host_mismatch' });
          return;
        }
        // Mark used atomically; a concurrent replay loses the race here.
        const marked = await client.query(
          'UPDATE enrollment_tokens SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id',
          [enrollment.id]
        );
        if (marked.rowCount === 0) {
          await client.query('ROLLBACK');
          res.status(401).json({ error: 'enrollment_already_used' });
          return;
        }
        const tenantId = enrollment.tenantId as string;
        // The host id must be new or already belong to the token's tenant;
        // otherwise a tenant could take over (and revoke the credential of)
        // another tenant's host by naming its id.
        const owner = await hostOwner(client, hostId);
        if (owner && owner !== tenantId) {
          await client.query('ROLLBACK');
          await audit(client, {
            tenantId,
            action: 'enrollment_host_tenant_mismatch',
            subjectType: 'enrollment',
            subjectId: enrollment.id as string,
            details: { hostId }
          }).catch(() => undefined);
          res.status(403).json({ error: 'enrollment_host_mismatch' });
          return;
        }
        await setTenant(client, tenantId);
        // The agent's hostname names a host that has no name yet; a name
        // an admin chose is never replaced.
        const host = await client.query(
          `INSERT INTO hosts (id, tenant_id, agent_version, last_seen_at, name)
           VALUES ($1, $2, $3, now(), $4)
           ON CONFLICT (id) DO UPDATE SET agent_version = EXCLUDED.agent_version, last_seen_at = now(),
             name = COALESCE(hosts.name, EXCLUDED.name)
           WHERE hosts.tenant_id = EXCLUDED.tenant_id
           RETURNING id`,
          [hostId, tenantId, agentVersion ?? 'unknown', reportedName.success ? reportedName.data : null]
        );
        if (host.rowCount !== 1) {
          await client.query('ROLLBACK');
          res.status(403).json({ error: 'enrollment_host_mismatch' });
          return;
        }
        // One active credential per host: revoke any previous one first
        // (scoped to the tenant, never another tenant's credential).
        await client.query(
          'UPDATE agent_credentials SET revoked_at = now() WHERE host_id = $1 AND tenant_id = $2 AND revoked_at IS NULL',
          [hostId, tenantId]
        );
        const credential = randomToken();
        await client.query(
          `INSERT INTO agent_credentials (tenant_id, host_id, credential_hash) VALUES ($1, $2, $3)`,
          [tenantId, hostId, sha256Hex(credential)]
        );
        await audit(client, {
          tenantId,
          action: 'enrollment_used',
          subjectType: 'host',
          subjectId: hostId,
          details: { enrollmentId: enrollment.id as string }
        });
        await client.query('COMMIT');
        // The credential is returned once only; only its hash is stored.
        res.status(201).json({ credential, hostId, tenantId });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.post(
    '/v1/admin/agents/:hostId/rotate',
    asyncHandler(async (req, res) => {
      const parsed = tenantBodySchema.safeParse(req.body);
      const hostId = uuidSchema.safeParse(req.params.hostId);
      if (!parsed.success || !hostId.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const tenantId = parsed.data.tenantId;
      const admin = await requireTenant(req, res, tenantId, 'tenant_admin');
      if (!admin) return;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const host = await client.query('SELECT id FROM hosts WHERE id = $1 AND tenant_id = $2', [
          hostId.data,
          tenantId
        ]);
        if (host.rowCount === 0) {
          await client.query('ROLLBACK');
          res.status(404).json({ error: 'host_not_found' });
          return;
        }
        const old = await client.query(
          `UPDATE agent_credentials SET revoked_at = now()
           WHERE host_id = $1 AND tenant_id = $2 AND revoked_at IS NULL RETURNING id`,
          [hostId.data, tenantId]
        );
        const credential = randomToken();
        await client.query(
          `INSERT INTO agent_credentials (tenant_id, host_id, credential_hash, rotated_from)
           VALUES ($1, $2, $3, $4)`,
          [tenantId, hostId.data, sha256Hex(credential), old.rows[0]?.id ?? null]
        );
        await audit(client, {
          tenantId,
          actorId: admin.id,
          action: 'credential_rotated',
          subjectType: 'host',
          subjectId: hostId.data,
          details: { rotatedFrom: old.rows[0]?.id ?? null }
        });
        await client.query('COMMIT');
        res.status(201).json({ credential, hostId: hostId.data, tenantId });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.post(
    '/v1/admin/agents/:hostId/revoke',
    asyncHandler(async (req, res) => {
      const parsed = tenantBodySchema.safeParse(req.body);
      const hostId = uuidSchema.safeParse(req.params.hostId);
      if (!parsed.success || !hostId.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const tenantId = parsed.data.tenantId;
      const admin = await requireTenant(req, res, tenantId, 'tenant_admin');
      if (!admin) return;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const revoked = await client.query(
          `UPDATE agent_credentials SET revoked_at = now()
           WHERE host_id = $1 AND tenant_id = $2 AND revoked_at IS NULL RETURNING id`,
          [hostId.data, tenantId]
        );
        if (revoked.rowCount === 0) {
          await client.query('ROLLBACK');
          res.status(404).json({ error: 'no_active_credential' });
          return;
        }
        await audit(client, {
          tenantId,
          actorId: admin.id,
          action: 'credential_revoked',
          subjectType: 'host',
          subjectId: hostId.data
        });
        await client.query('COMMIT');
        res.json({ revoked: true, hostId: hostId.data, tenantId });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  // --- Tenant-scoped reads (RBAC) ---

  app.get(
    '/v1/tenants/:tenantId/hosts',
    asyncHandler(async (req, res) => {
      const tenantId = tenantIdSchema.safeParse(req.params.tenantId);
      if (!tenantId.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const user = await requireTenant(req, res, tenantId.data, 'read_only_manager');
      if (!user) return;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId.data);
        const hosts = await client.query(
          `SELECT id, tenant_id AS "tenantId", name, agent_version AS "agentVersion", last_seen_at AS "lastSeenAt"
           FROM hosts WHERE tenant_id = $1 ORDER BY last_seen_at DESC`,
          [tenantId.data]
        );
        await client.query('COMMIT');
        res.json({ hosts: hosts.rows });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  // --- Issue #8: dashboard / incident workflow ---

  function tenantParam(req: Request, res: Response): string | null {
    const parsed = tenantIdSchema.safeParse(req.params.tenantId);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_payload' });
      return null;
    }
    return parsed.data;
  }

  app.get(
    '/v1/tenants/:tenantId/fleet',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const user = await requireTenant(req, res, tenantId, 'read_only_manager');
      if (!user) return;
      res.json(await fleetSnapshot(db, tenantId));
    })
  );

  app.get(
    '/v1/tenants/:tenantId/fleet/export',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const user = await requireTenant(req, res, tenantId, 'read_only_manager');
      if (!user) return;
      const snapshot = await fleetSnapshot(db, tenantId);
      // Quote every field, and neutralize spreadsheet formulas (CWE-1236):
      // a text cell starting with = + - @ or a tab/CR is prefixed with a
      // single quote so Excel/Sheets/LibreOffice treat it as text. Host
      // names and agent versions are client-controlled, so this matters.
      const esc = (v: string | number | null | undefined): string => {
        let s = v === null || v === undefined ? '' : String(v);
        if (typeof v !== 'number' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
        return `"${s.replace(/"/g, '""')}"`;
      };
      const lines = [
        'host_id,name,agent_version,last_seen_at,health,temperature_c,cpu_percent,memory_percent'
      ];
      for (const h of snapshot.hosts) {
        lines.push(
          [
            esc(h.id),
            esc(h.name),
            esc(h.agentVersion),
            esc(h.lastSeenAt),
            esc(h.health),
            esc(h.latest.temperature_c?.value),
            esc(h.latest.cpu_percent?.value),
            esc(h.latest.memory_percent?.value)
          ].join(',')
        );
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="servitor-fleet.csv"');
      res.send(lines.join('\n') + '\n');
    })
  );

  app.get(
    '/v1/tenants/:tenantId/fleet/stream',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const user = await requireTenant(req, res, tenantId, 'read_only_manager');
      if (!user) return;
      // The stream may not outlive the access token that opened it.
      const bearer = parseBearer(req);
      const tokenPayload = bearer ? verifyJwt(bearer, jwtSecret) : null;
      if (!tokenPayload) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      const openForUser = streamsByUser.get(user.id) ?? 0;
      if (openForUser >= MAX_STREAMS_PER_USER || streamsTotal >= maxStreamsTotal) {
        res.status(429).json({ error: 'too_many_streams' });
        return;
      }
      streamsByUser.set(user.id, openForUser + 1);
      streamsTotal += 1;

      // Live subscription: auth is enforced before streaming starts, then
      // re-checked on every tick. Snapshot poll (5 s), not a push feed —
      // see the issue #8 design doc.
      let closed = false;
      let inFlight = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      let expiry: ReturnType<typeof setTimeout> | undefined;
      // Release everything exactly once, whichever way the stream ends
      // (client disconnect, socket error, token expiry, revoked access).
      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        streamEnders.delete(end);
        if (timer) clearInterval(timer);
        if (expiry) clearTimeout(expiry);
        const remaining = (streamsByUser.get(user.id) ?? 1) - 1;
        if (remaining > 0) streamsByUser.set(user.id, remaining);
        else streamsByUser.delete(user.id);
        streamsTotal = Math.max(0, streamsTotal - 1);
      };
      const end = (reason: string): void => {
        if (closed) return;
        try {
          res.write(`event: end\ndata: ${JSON.stringify({ reason })}\n\n`);
        } catch {
          // The socket may already be gone.
        }
        cleanup();
        res.end();
      };
      // Register before the first await so an early disconnect is not missed.
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.on('error', cleanup);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      if (!closed) streamEnders.add(end);
      const push = async (): Promise<void> => {
        if (closed || inFlight) return; // never overlap slow snapshots
        inFlight = true;
        try {
          if (!(await stillAuthorized(user.id, tenantId, 'read_only_manager'))) {
            end('forbidden');
            return;
          }
          const snapshot = await fleetSnapshot(db, tenantId);
          if (!closed) res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
        } catch {
          // A failed snapshot must not kill the stream; the next tick retries.
        } finally {
          inFlight = false;
        }
      };
      expiry = setTimeout(() => end('token_expired'), Math.max(0, tokenPayload.exp * 1000 - Date.now()));
      timer = setInterval(() => void push(), FLEET_STREAM_INTERVAL_MS);
      await push();
    })
  );

  app.get(
    '/v1/tenants/:tenantId/hosts/:hostId',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const hostId = uuidSchema.safeParse(req.params.hostId);
      if (!hostId.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const user = await requireTenant(req, res, tenantId, 'read_only_manager');
      if (!user) return;
      const snapshot = await fleetSnapshot(db, tenantId);
      const host = snapshot.hosts.find((h) => h.id === hostId.data);
      if (!host) {
        res.status(404).json({ error: 'host_not_found' });
        return;
      }
      const metric = req.query.metric ? z.enum(['temperature_c', 'cpu_percent', 'memory_percent']).safeParse(req.query.metric) : null;
      if (req.query.metric && (!metric || !metric.success)) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const limit = Math.min(Math.max(Number(req.query.limit ?? 100) || 100, 1), 1000);
      const from = typeof req.query.from === 'string' ? new Date(req.query.from) : null;
      const to = typeof req.query.to === 'string' ? new Date(req.query.to) : null;
      if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const params: unknown[] = [tenantId, hostId.data];
        let where = 'tenant_id = $1 AND host_id = $2';
        if (metric?.success) {
          params.push(metric.data);
          where += ` AND name = $${params.length}`;
        }
        if (from) {
          params.push(from);
          where += ` AND observed_at >= $${params.length}`;
        }
        if (to) {
          params.push(to);
          where += ` AND observed_at <= $${params.length}`;
        }
        params.push(limit);
        const history = await client.query(
          `SELECT name, value, unit, source, observed_at AS "observedAt"
           FROM metric_samples WHERE ${where} ORDER BY observed_at DESC LIMIT $${params.length}`,
          params
        );
        await client.query('COMMIT');
        res.json({ host, history: history.rows });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  // Rename a host. Admins only: the name appears in every alert.
  app.patch(
    '/v1/tenants/:tenantId/hosts/:hostId',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const hostId = uuidSchema.safeParse(req.params.hostId);
      const body = z.object({ name: hostNameSchema }).strict().safeParse(req.body);
      if (!hostId.success || !body.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const user = await requireTenant(req, res, tenantId, 'tenant_admin');
      if (!user) return;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const before = await client.query('SELECT name FROM hosts WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [
          hostId.data,
          tenantId
        ]);
        if (!before.rowCount) {
          await client.query('ROLLBACK');
          res.status(404).json({ error: 'host_not_found' });
          return;
        }
        await client.query('UPDATE hosts SET name = $3 WHERE id = $1 AND tenant_id = $2', [hostId.data, tenantId, body.data.name]);
        await audit(client, {
          tenantId,
          actorId: user.id,
          action: 'host_renamed',
          subjectType: 'host',
          subjectId: hostId.data,
          details: { from: before.rows[0].name ?? null, to: body.data.name }
        });
        await client.query('COMMIT');
        res.json({ id: hostId.data, name: body.data.name });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  // Time-bucketed history of one metric for one host, for charts. Raw
  // samples are summarised in the database (avg/min/max/count per bucket),
  // so a week of 15-second samples is a few hundred points, not 40,000.
  // A bucket with no samples is left out: a client draws it as a gap, which
  // is how an offline period shows on a chart.
  app.get(
    '/v1/tenants/:tenantId/hosts/:hostId/history',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const hostId = uuidSchema.safeParse(req.params.hostId);
      const query = historyQuerySchema.safeParse(req.query);
      if (!hostId.success || !query.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const user = await requireTenant(req, res, tenantId, 'read_only_manager');
      if (!user) return;
      const range = historyWindow(query.data, Date.now());
      if ('error' in range) {
        res.status(400).json({ error: range.error });
        return;
      }
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const host = await client.query('SELECT 1 FROM hosts WHERE id = $1 AND tenant_id = $2', [hostId.data, tenantId]);
        if (!host.rowCount) {
          await client.query('ROLLBACK');
          res.status(404).json({ error: 'host_not_found' });
          return;
        }
        const buckets = await client.query(
          `SELECT date_bin(make_interval(secs => $4), observed_at, TIMESTAMPTZ '2000-01-01 00:00:00+00') AS start,
                  avg(value)::float8 AS avg, min(value)::float8 AS min, max(value)::float8 AS max, count(*)::int AS count
           FROM metric_samples
           WHERE tenant_id = $1 AND host_id = $2 AND name = $3 AND observed_at >= $5 AND observed_at < $6
           GROUP BY 1 ORDER BY 1`,
          [tenantId, hostId.data, query.data.metric, range.bucketSeconds, range.from, range.to]
        );
        await client.query('COMMIT');
        res.json({
          hostId: hostId.data,
          metric: query.data.metric,
          unit: METRIC_RULES[query.data.metric].unit,
          from: range.from.toISOString(),
          to: range.to.toISOString(),
          bucketSeconds: range.bucketSeconds,
          points: buckets.rows.map((r) => ({
            start: (r.start as Date).toISOString(),
            avg: r.avg as number,
            min: r.min as number,
            max: r.max as number,
            count: r.count as number
          }))
        });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.get(
    '/v1/tenants/:tenantId/policies',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const user = await requireTenant(req, res, tenantId, 'read_only_manager');
      if (!user) return;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const policies = await client.query(
          `SELECT id, tenant_id AS "tenantId", name, metric,
                  warning_threshold AS "warningThreshold", critical_threshold AS "criticalThreshold",
                  sustained_seconds AS "sustainedSeconds", hysteresis, enabled, version,
                  created_at AS "createdAt", updated_at AS "updatedAt"
           FROM alert_policies WHERE tenant_id = $1 ORDER BY created_at`,
          [tenantId]
        );
        await client.query('COMMIT');
        res.json({ policies: policies.rows });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.post(
    '/v1/tenants/:tenantId/policies',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const parsed = policySchema.safeParse(req.body);
      if (!parsed.success || !policyValid(parsed.data)) {
        res.status(400).json({ error: 'invalid_policy', details: parsed.success ? undefined : parsed.error.flatten() });
        return;
      }
      const admin = await requireTenant(req, res, tenantId, 'tenant_admin');
      if (!admin) return;
      const p = parsed.data;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const created = await client.query(
          `INSERT INTO alert_policies
             (tenant_id, name, metric, warning_threshold, critical_threshold, sustained_seconds, hysteresis, enabled, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING id, version`,
          [tenantId, p.name, p.metric, p.warningThreshold, p.criticalThreshold, p.sustainedSeconds, p.hysteresis, p.enabled, admin.id]
        );
        const policyId = created.rows[0].id as string;
        await client.query(
          `INSERT INTO alert_policy_versions
             (policy_id, tenant_id, version, name, metric, warning_threshold, critical_threshold, sustained_seconds, hysteresis, enabled, changed_by)
           VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [policyId, tenantId, p.name, p.metric, p.warningThreshold, p.criticalThreshold, p.sustainedSeconds, p.hysteresis, p.enabled, admin.id]
        );
        await audit(client, {
          tenantId,
          actorId: admin.id,
          action: 'policy_created',
          subjectType: 'policy',
          subjectId: policyId,
          details: { name: p.name, metric: p.metric, version: 1 }
        });
        await client.query('COMMIT');
        res.status(201).json({
          policy: { id: policyId, tenantId, ...p, version: 1 }
        });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.patch(
    '/v1/tenants/:tenantId/policies/:policyId',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const policyId = uuidSchema.safeParse(req.params.policyId);
      const parsed = policyPatchSchema.safeParse(req.body);
      if (!tenantId || !policyId.success || !parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const admin = await requireTenant(req, res, tenantId, 'tenant_admin');
      if (!admin) return;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const current = await client.query(
          `SELECT id, name, metric, warning_threshold AS "warningThreshold",
                  critical_threshold AS "criticalThreshold", sustained_seconds AS "sustainedSeconds",
                  hysteresis, enabled, version
           FROM alert_policies WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
          [policyId.data, tenantId]
        );
        if (current.rowCount === 0) {
          await client.query('ROLLBACK');
          res.status(404).json({ error: 'policy_not_found' });
          return;
        }
        const merged = { ...current.rows[0], ...parsed.data };
        if (!policyValid(merged as { warningThreshold: number; criticalThreshold: number; hysteresis: number })) {
          await client.query('ROLLBACK');
          res.status(400).json({ error: 'invalid_policy' });
          return;
        }
        const newVersion = (current.rows[0].version as number) + 1;
        await client.query(
          `UPDATE alert_policies SET name = $2, metric = $3, warning_threshold = $4,
                  critical_threshold = $5, sustained_seconds = $6, hysteresis = $7,
                  enabled = $8, version = $9, updated_at = now()
           WHERE id = $1`,
          [
            policyId.data,
            merged.name,
            merged.metric,
            merged.warningThreshold,
            merged.criticalThreshold,
            merged.sustainedSeconds,
            merged.hysteresis,
            merged.enabled,
            newVersion
          ]
        );
        await client.query(
          `INSERT INTO alert_policy_versions
             (policy_id, tenant_id, version, name, metric, warning_threshold, critical_threshold, sustained_seconds, hysteresis, enabled, changed_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            policyId.data,
            tenantId,
            newVersion,
            merged.name,
            merged.metric,
            merged.warningThreshold,
            merged.criticalThreshold,
            merged.sustainedSeconds,
            merged.hysteresis,
            merged.enabled,
            admin.id
          ]
        );
        // The evaluator only loads enabled policies, and an incident's rule
        // key includes the metric, so after either change nothing would ever
        // recover this policy's open incidents. Close them here instead.
        const closeReason =
          current.rows[0].enabled && !merged.enabled
            ? 'policy_disabled'
            : current.rows[0].metric !== merged.metric
              ? 'policy_metric_changed'
              : null;
        let incidentsClosed = 0;
        if (closeReason) {
          const closed = await client.query(
            `WITH open AS (
               SELECT id, status FROM incidents
               WHERE tenant_id = $1 AND policy_id = $2 AND status IN ('open', 'in_progress')
               FOR UPDATE
             )
             UPDATE incidents i SET status = 'resolved', resolved_at = now()
             FROM open WHERE i.id = open.id
             RETURNING i.id, open.status AS "previousStatus"`,
            [tenantId, policyId.data]
          );
          for (const row of closed.rows as { id: string; previousStatus: string }[]) {
            await client.query(
              `INSERT INTO incident_events (incident_id, tenant_id, actor_id, event_type, from_value, to_value)
               VALUES ($1, $2, $3, 'resolved', $4, 'resolved')`,
              [row.id, tenantId, admin.id, row.previousStatus]
            );
            await audit(client, {
              tenantId,
              actorId: admin.id,
              action: 'incident_resolved',
              subjectType: 'incident',
              subjectId: row.id,
              details: { reason: closeReason, policyId: policyId.data }
            });
          }
          incidentsClosed = closed.rowCount ?? 0;
        }
        await audit(client, {
          tenantId,
          actorId: admin.id,
          action: 'policy_updated',
          subjectType: 'policy',
          subjectId: policyId.data,
          details: { version: newVersion, ...(closeReason ? { incidentsClosed } : {}) }
        });
        await client.query('COMMIT');
        res.json({
          incidentsClosed,
          policy: {
            id: policyId.data,
            tenantId,
            name: merged.name,
            metric: merged.metric,
            warningThreshold: merged.warningThreshold,
            criticalThreshold: merged.criticalThreshold,
            sustainedSeconds: merged.sustainedSeconds,
            hysteresis: merged.hysteresis,
            enabled: merged.enabled,
            version: newVersion
          }
        });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.post(
    '/v1/tenants/:tenantId/evaluate',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const user = await requireTenant(req, res, tenantId, 'analyst');
      if (!user) return;
      const result = await evaluateTenant(db, tenantId);
      if (result.incidentsOpened + result.incidentsEscalated > 0) dispatcher?.kick();
      res.json(result);
    })
  );

  app.get(
    '/v1/tenants/:tenantId/incidents',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const user = await requireTenant(req, res, tenantId, 'read_only_manager');
      if (!user) return;
      const status = typeof req.query.status === 'string' ? req.query.status : null;
      const severity = typeof req.query.severity === 'string' ? req.query.severity : null;
      const hostId = typeof req.query.hostId === 'string' ? req.query.hostId : null;
      if (
        (status && !['open', 'in_progress', 'resolved'].includes(status)) ||
        (severity && !['warning', 'critical'].includes(severity)) ||
        (hostId && !uuidSchema.safeParse(hostId).success)
      ) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const params: unknown[] = [tenantId];
        let where = 'tenant_id = $1';
        if (status) {
          params.push(status);
          where += ` AND status = $${params.length}`;
        }
        if (severity) {
          params.push(severity);
          where += ` AND severity = $${params.length}`;
        }
        if (hostId) {
          params.push(hostId);
          where += ` AND host_id = $${params.length}`;
        }
        const incidents = await client.query(
          `SELECT id, tenant_id AS "tenantId", host_id AS "hostId", rule_key AS "ruleKey",
                  severity, status, policy_id AS "policyId", policy_version AS "policyVersion",
                  metric, current_value AS "currentValue",
                  acknowledged_by AS "acknowledgedBy", acknowledged_at AS "acknowledgedAt",
                  assigned_to AS "assignedTo", opened_at AS "openedAt", resolved_at AS "resolvedAt"
           FROM incidents WHERE ${where} ORDER BY opened_at DESC LIMIT 200`,
          params
        );
        await client.query('COMMIT');
        res.json({ incidents: incidents.rows });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.get(
    '/v1/tenants/:tenantId/incidents/:incidentId',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const incidentId = uuidSchema.safeParse(req.params.incidentId);
      if (!incidentId.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const user = await requireTenant(req, res, tenantId, 'read_only_manager');
      if (!user) return;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const incident = await client.query(
          `SELECT id, tenant_id AS "tenantId", host_id AS "hostId", rule_key AS "ruleKey",
                  severity, status, policy_id AS "policyId", policy_version AS "policyVersion",
                  metric, current_value AS "currentValue",
                  acknowledged_by AS "acknowledgedBy", acknowledged_at AS "acknowledgedAt",
                  assigned_to AS "assignedTo", opened_at AS "openedAt", resolved_at AS "resolvedAt"
           FROM incidents WHERE id = $1 AND tenant_id = $2`,
          [incidentId.data, tenantId]
        );
        if (incident.rowCount === 0) {
          await client.query('ROLLBACK');
          res.status(404).json({ error: 'incident_not_found' });
          return;
        }
        const notes = await client.query(
          `SELECT id, author_id AS "authorId", body, created_at AS "createdAt"
           FROM incident_notes WHERE incident_id = $1 ORDER BY created_at`,
          [incidentId.data]
        );
        const events = await client.query(
          `SELECT id, actor_id AS "actorId", event_type AS "eventType",
                  from_value AS "fromValue", to_value AS "toValue", created_at AS "createdAt"
           FROM incident_events WHERE incident_id = $1 ORDER BY created_at`,
          [incidentId.data]
        );
        await client.query('COMMIT');
        res.json({ incident: incident.rows[0], notes: notes.rows, events: events.rows });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  /** Load an open/in-progress incident of this tenant, or send 404. */
  async function loadOpenIncident(
    client: pg.PoolClient,
    tenantId: string,
    incidentId: string,
    res: Response
  ): Promise<{ id: string; status: string; severity: string } | null> {
    // Locked for the rest of the action: the alert evaluator locks open
    // incidents the same way, so a resolve cannot interleave with an
    // evaluation that is about to escalate or recover the same incident.
    const found = await client.query(
      `SELECT id, status, severity FROM incidents WHERE id = $1 AND tenant_id = $2 FOR UPDATE`,
      [incidentId, tenantId]
    );
    if (found.rowCount === 0) {
      res.status(404).json({ error: 'incident_not_found' });
      return null;
    }
    return found.rows[0] as { id: string; status: string; severity: string };
  }

  async function incidentAction(
    req: AuthedRequest,
    res: Response,
    run: (client: pg.PoolClient, incident: { id: string; status: string; severity: string }) => Promise<void>
  ): Promise<void> {
    const tenantId = tenantParam(req, res);
    if (!tenantId) return;
    const incidentId = uuidSchema.safeParse(req.params.incidentId);
    if (!incidentId.success) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }
    const user = await requireTenant(req, res, tenantId, 'analyst');
    if (!user) return;
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      await setTenant(client, tenantId);
      const incident = await loadOpenIncident(client, tenantId, incidentId.data, res);
      if (!incident) {
        await client.query('ROLLBACK');
        return;
      }
      await run(client, incident);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  app.post(
    '/v1/tenants/:tenantId/incidents/:incidentId/acknowledge',
    asyncHandler(async (req, res) => {
      let done = false;
      await incidentAction(req, res, async (client, incident) => {
        if (incident.status === 'resolved') {
          res.status(400).json({ error: 'invalid_state' });
          return;
        }
        const user = (req as AuthedRequest).user as AuthenticatedUser;
        await client.query(
          `UPDATE incidents SET acknowledged_by = $2, acknowledged_at = now() WHERE id = $1`,
          [incident.id, user.id]
        );
        await client.query(
          `INSERT INTO incident_events (incident_id, tenant_id, actor_id, event_type) VALUES ($1, $2, $3, 'acknowledged')`,
          [incident.id, req.params.tenantId, user.id]
        );
        const tenantId = req.params.tenantId as string;
        await audit(client, {
          tenantId,
          actorId: user.id,
          action: 'incident_acknowledged',
          subjectType: 'incident',
          subjectId: incident.id
        });
        done = true;
      });
      if (done) res.json({ acknowledged: true });
    })
  );

  app.post(
    '/v1/tenants/:tenantId/incidents/:incidentId/assign',
    asyncHandler(async (req, res) => {
      const parsed = assignSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      let done = false;
      await incidentAction(req, res, async (client, incident) => {
        if (incident.status === 'resolved') {
          res.status(400).json({ error: 'invalid_state' });
          return;
        }
        const user = (req as AuthedRequest).user as AuthenticatedUser;
        const tenantId = req.params.tenantId as string;
        const member = await client.query(
          'SELECT 1 FROM tenant_memberships WHERE tenant_id = $1 AND user_id = $2',
          [tenantId, parsed.data.userId]
        );
        if (member.rowCount === 0) {
          res.status(400).json({ error: 'assignee_not_member' });
          return;
        }
        await client.query(
          `UPDATE incidents SET assigned_to = $2, status = 'in_progress' WHERE id = $1`,
          [incident.id, parsed.data.userId]
        );
        await client.query(
          `INSERT INTO incident_events (incident_id, tenant_id, actor_id, event_type, to_value) VALUES ($1, $2, $3, 'assigned', $4)`,
          [incident.id, tenantId, user.id, parsed.data.userId]
        );
        await audit(client, {
          tenantId,
          actorId: user.id,
          action: 'incident_assigned',
          subjectType: 'incident',
          subjectId: incident.id,
          details: { assignedTo: parsed.data.userId }
        });
        done = true;
      });
      if (done) res.json({ assigned: true });
    })
  );

  app.post(
    '/v1/tenants/:tenantId/incidents/:incidentId/notes',
    asyncHandler(async (req, res) => {
      const parsed = noteSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      let created: Record<string, unknown> | null = null;
      await incidentAction(req, res, async (client, incident) => {
        if (incident.status === 'resolved') {
          res.status(400).json({ error: 'invalid_state' });
          return;
        }
        const user = (req as AuthedRequest).user as AuthenticatedUser;
        const tenantId = req.params.tenantId as string;
        const note = await client.query(
          `INSERT INTO incident_notes (incident_id, tenant_id, author_id, body)
           VALUES ($1, $2, $3, $4) RETURNING id, body, created_at AS "createdAt"`,
          [incident.id, tenantId, user.id, parsed.data.body]
        );
        await client.query(
          `INSERT INTO incident_events (incident_id, tenant_id, actor_id, event_type) VALUES ($1, $2, $3, 'note_added')`,
          [incident.id, tenantId, user.id]
        );
        await audit(client, {
          tenantId,
          actorId: user.id,
          action: 'incident_note_added',
          subjectType: 'incident',
          subjectId: incident.id,
          details: { noteId: note.rows[0].id }
        });
        created = note.rows[0] as Record<string, unknown>;
      });
      // Answer only after the transaction committed, like the other actions.
      if (created) res.status(201).json({ note: created });
    })
  );

  app.post(
    '/v1/tenants/:tenantId/incidents/:incidentId/severity',
    asyncHandler(async (req, res) => {
      const parsed = severitySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      let done = false;
      await incidentAction(req, res, async (client, incident) => {
        if (incident.status === 'resolved') {
          res.status(400).json({ error: 'invalid_state' });
          return;
        }
        const user = (req as AuthedRequest).user as AuthenticatedUser;
        const tenantId = req.params.tenantId as string;
        await client.query(`UPDATE incidents SET severity = $2 WHERE id = $1`, [
          incident.id,
          parsed.data.severity
        ]);
        await client.query(
          `INSERT INTO incident_events (incident_id, tenant_id, actor_id, event_type, from_value, to_value)
           VALUES ($1, $2, $3, 'severity_changed', $4, $5)`,
          [incident.id, tenantId, user.id, incident.severity, parsed.data.severity]
        );
        await audit(client, {
          tenantId,
          actorId: user.id,
          action: 'incident_severity_changed',
          subjectType: 'incident',
          subjectId: incident.id,
          details: { from: incident.severity, to: parsed.data.severity }
        });
        done = true;
      });
      if (done) res.json({ severity: parsed.data.severity });
    })
  );

  app.post(
    '/v1/tenants/:tenantId/incidents/:incidentId/resolve',
    asyncHandler(async (req, res) => {
      let done = false;
      await incidentAction(req, res, async (client, incident) => {
        if (incident.status === 'resolved') {
          res.status(400).json({ error: 'invalid_state' });
          return;
        }
        const user = (req as AuthedRequest).user as AuthenticatedUser;
        const tenantId = req.params.tenantId as string;
        await client.query(
          `UPDATE incidents SET status = 'resolved', resolved_at = now() WHERE id = $1`,
          [incident.id]
        );
        await client.query(
          `INSERT INTO incident_events (incident_id, tenant_id, actor_id, event_type, from_value, to_value)
           VALUES ($1, $2, $3, 'resolved', $4, 'resolved')`,
          [incident.id, tenantId, user.id, incident.status]
        );
        await audit(client, {
          tenantId,
          actorId: user.id,
          action: 'incident_resolved',
          subjectType: 'incident',
          subjectId: incident.id
        });
        done = true;
      });
      if (done) res.json({ resolved: true });
    })
  );

  // Tenant members, so a client can show who acknowledged or owns an
  // incident and offer assignees. Any member of the tenant may read it.
  app.get(
    '/v1/tenants/:tenantId/members',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const user = await requireTenant(req, res, tenantId, 'read_only_manager');
      if (!user) return;
      const members = await db.query(
        `SELECT u.id, u.email, m.role
         FROM tenant_memberships m JOIN users u ON u.id = m.user_id
         WHERE m.tenant_id = $1 ORDER BY u.email`,
        [tenantId]
      );
      res.json({ members: members.rows });
    })
  );

  app.get(
    '/v1/tenants/:tenantId/audit',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const user = await requireTenant(req, res, tenantId, 'read_only_manager');
      if (!user) return;
      const limit = Math.min(Math.max(Number(req.query.limit ?? 100) || 100, 1), 500);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const events = await client.query(
          `SELECT id, tenant_id AS "tenantId", actor_id AS "actorId", action,
                  subject_type AS "subjectType", subject_id AS "subjectId",
                  details, created_at AS "createdAt"
           FROM audit_events WHERE tenant_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
          [tenantId, limit]
        );
        await client.query('COMMIT');
        res.json({ events: events.rows });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  // --- Notification delivery: Web Push subscriptions and delivery status ---

  app.get('/v1/webpush/public-key', (_req, res) => {
    if (!vapidPublicKey || !dispatcher?.channels.includes('webpush')) {
      res.status(404).json({ error: 'webpush_not_configured' });
      return;
    }
    res.json({ publicKey: vapidPublicKey });
  });

  const webPushSubscriptionSchema = z.object({
    endpoint: z.string().url().max(2048).refine((v) => v.startsWith('https://'), 'endpoint must be https'),
    keys: z.object({ p256dh: z.string().min(1).max(512), auth: z.string().min(1).max(512) })
  });

  app.post(
    '/v1/tenants/:tenantId/webpush-subscriptions',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const parsed = webPushSubscriptionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const user = await requireTenant(req, res, tenantId, 'read_only_manager');
      if (!user) return;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const saved = await client.query(
          `INSERT INTO webpush_subscriptions (tenant_id, user_id, endpoint, p256dh, auth)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (tenant_id, endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth
           RETURNING id`,
          [tenantId, user.id, parsed.data.endpoint, parsed.data.keys.p256dh, parsed.data.keys.auth]
        );
        const id = saved.rows[0].id as string;
        await audit(client, { tenantId, actorId: user.id, action: 'webpush_subscribed', subjectType: 'webpush_subscription', subjectId: id });
        await client.query('COMMIT');
        res.status(201).json({ id });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.delete(
    '/v1/tenants/:tenantId/webpush-subscriptions/:subscriptionId',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const subscriptionId = tenantIdSchema.safeParse(req.params.subscriptionId);
      if (!subscriptionId.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const user = await requireTenant(req, res, tenantId, 'read_only_manager');
      if (!user) return;
      const isAdmin = user.memberships.some((m) => m.tenantId === tenantId && m.role === 'tenant_admin');
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const deleted = await client.query(
          `DELETE FROM webpush_subscriptions WHERE id = $1 AND tenant_id = $2 AND ($3::boolean OR user_id = $4) RETURNING id`,
          [subscriptionId.data, tenantId, isAdmin, user.id]
        );
        if (deleted.rowCount) {
          await audit(client, { tenantId, actorId: user.id, action: 'webpush_unsubscribed', subjectType: 'webpush_subscription', subjectId: subscriptionId.data });
        }
        await client.query('COMMIT');
        if (!deleted.rowCount) {
          res.status(404).json({ error: 'not_found' });
          return;
        }
        res.status(204).end();
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.get(
    '/v1/tenants/:tenantId/notifications',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const user = await requireTenant(req, res, tenantId, 'read_only_manager');
      if (!user) return;
      const limit = Math.min(Math.max(Number(req.query.limit ?? 100) || 100, 1), 500);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const rows = await client.query(
          `SELECT i.id, i.incident_id AS "incidentId", i.channel, i.status, i.attempt_count AS "attemptCount",
                  i.created_at AS "createdAt", i.sent_at AS "sentAt", i.next_attempt_at AS "nextAttemptAt",
                  i.last_error AS "lastError",
                  COALESCE((SELECT json_agg(json_build_object('outcome', a.outcome, 'attemptedAt', a.attempted_at,
                              'provider', a.provider, 'providerMessageId', a.provider_message_id,
                              'durationMs', a.duration_ms, 'detail', a.detail) ORDER BY a.attempted_at, a.id)
                            FROM notification_attempts a WHERE a.intent_id = i.id AND a.tenant_id = $1), '[]'::json) AS attempts
           FROM notification_intents i WHERE i.tenant_id = $1 ORDER BY i.created_at DESC LIMIT $2`,
          [tenantId, limit]
        );
        await client.query('COMMIT');
        res.json({ notifications: rows.rows, deliveryChannels: dispatcher?.channels ?? [] });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  // --- Tenant data lifecycle: retention policy and deletion requests ---

  const retentionDays = z.number().int().min(1).max(3650).nullable().optional();
  const retentionSchema = z.object({ telemetryDays: retentionDays, incidentDays: retentionDays, auditDays: retentionDays });

  app.get(
    '/v1/tenants/:tenantId/retention',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const user = await requireTenant(req, res, tenantId, 'tenant_admin');
      if (!user) return;
      const policy = await effectiveRetention(db, tenantId, retentionDefaults);
      const runs = await db.query(
        `SELECT job, dry_run AS "dryRun", status, started_at AS "startedAt", finished_at AS "finishedAt", counts
         FROM lifecycle_job_runs WHERE tenant_id = $1 ORDER BY started_at DESC LIMIT 10`,
        [tenantId]
      );
      const deletion = await db.query(
        `SELECT id, status, requested_at AS "requestedAt", execute_after AS "executeAfter"
         FROM tenant_deletion_requests WHERE tenant_id = $1 AND status = 'pending'`,
        [tenantId]
      );
      res.json({
        policy,
        defaults: retentionDefaults,
        enforcementEnabled: process.env.RETENTION_ENFORCEMENT_ENABLED === 'true',
        recentRuns: runs.rows,
        pendingDeletion: deletion.rows[0] ?? null
      });
    })
  );

  app.put(
    '/v1/tenants/:tenantId/retention',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const parsed = retentionSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const admin = await requireTenant(req, res, tenantId, 'tenant_admin');
      if (!admin) return;
      const p = parsed.data;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        await client.query(
          `INSERT INTO tenant_retention_policies (tenant_id, telemetry_days, incident_days, audit_days, updated_by, updated_at)
           VALUES ($1, $2, $3, $4, $5, now())
           ON CONFLICT (tenant_id) DO UPDATE SET telemetry_days = EXCLUDED.telemetry_days, incident_days = EXCLUDED.incident_days,
             audit_days = EXCLUDED.audit_days, updated_by = EXCLUDED.updated_by, updated_at = now()`,
          [tenantId, p.telemetryDays ?? null, p.incidentDays ?? null, p.auditDays ?? null, admin.id]
        );
        await audit(client, { tenantId, actorId: admin.id, action: 'retention_policy_updated', subjectType: 'tenant', subjectId: tenantId, details: p });
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      res.json({ policy: await effectiveRetention(db, tenantId, retentionDefaults) });
    })
  );

  app.post(
    '/v1/tenants/:tenantId/retention/dry-run',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const admin = await requireTenant(req, res, tenantId, 'tenant_admin');
      if (!admin) return;
      res.json(await runRetention(db, tenantId, retentionDefaults, { dryRun: true }));
    })
  );

  app.post(
    '/v1/tenants/:tenantId/deletion-request',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const admin = await requireTenant(req, res, tenantId, 'tenant_admin');
      if (!admin) return;
      if ((req.body as { confirmTenantId?: unknown } | undefined)?.confirmTenantId !== tenantId) {
        res.status(400).json({ error: 'confirmation_required' });
        return;
      }
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        const created = await client.query(
          `INSERT INTO tenant_deletion_requests (tenant_id, requested_by, execute_after)
           VALUES ($1, $2, now() + ($3::int * interval '1 day'))
           ON CONFLICT (tenant_id) WHERE status = 'pending' DO NOTHING
           RETURNING id, execute_after AS "executeAfter"`,
          [tenantId, admin.id, deletionGraceDays]
        );
        if (!created.rowCount) {
          await client.query('ROLLBACK');
          res.status(409).json({ error: 'deletion_already_requested' });
          return;
        }
        await audit(client, {
          tenantId,
          actorId: admin.id,
          action: 'tenant_deletion_requested',
          subjectType: 'tenant',
          subjectId: tenantId,
          details: { executeAfter: created.rows[0].executeAfter }
        });
        await client.query('COMMIT');
        res.status(201).json({ id: created.rows[0].id, executeAfter: created.rows[0].executeAfter });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  app.delete(
    '/v1/tenants/:tenantId/deletion-request',
    asyncHandler(async (req, res) => {
      const tenantId = tenantParam(req, res);
      if (!tenantId) return;
      const admin = await requireTenant(req, res, tenantId, 'tenant_admin');
      if (!admin) return;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await setTenant(client, tenantId);
        // Only before the grace period ends: once a request is due the
        // deletion job may already be purging, and a cancel it cannot see
        // would be answered 200 while the data is deleted anyway.
        const cancelled = await client.query(
          `UPDATE tenant_deletion_requests SET status = 'cancelled'
           WHERE tenant_id = $1 AND status = 'pending' AND execute_after > now() RETURNING id`,
          [tenantId]
        );
        if (cancelled.rowCount) {
          await audit(client, { tenantId, actorId: admin.id, action: 'tenant_deletion_cancelled', subjectType: 'tenant', subjectId: tenantId });
        }
        const due = cancelled.rowCount
          ? null
          : await client.query(`SELECT 1 FROM tenant_deletion_requests WHERE tenant_id = $1 AND status = 'pending'`, [tenantId]);
        await client.query('COMMIT');
        if (due?.rowCount) {
          res.status(409).json({ error: 'deletion_in_progress' });
          return;
        }
        if (!cancelled.rowCount) {
          res.status(404).json({ error: 'not_found' });
          return;
        }
        res.json({ cancelled: true });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    })
  );

  // --- Operational metrics (Prometheus text format; aggregate, no tenant ids) ---

  app.get(
    '/metrics',
    asyncHandler(async (req, res) => {
      if (!metricsToken) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      const supplied = parseBearer(req) ?? '';
      const a = createHash('sha256').update(supplied).digest();
      const b = createHash('sha256').update(metricsToken).digest();
      if (!timingSafeEqual(a, b)) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      const lines: string[] = [];
      const metric = (name: string, help: string, type: 'gauge' | 'counter', samples: [string, number][]) => {
        lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
        for (const [labels, value] of samples) lines.push(`${name}${labels} ${value}`);
      };
      let dbUp = 1;
      try {
        await db.query('SELECT 1');
      } catch {
        dbUp = 0;
      }
      metric('servitor_up', 'API process is serving requests.', 'gauge', [['', 1]]);
      metric('servitor_database_up', 'PostgreSQL answered SELECT 1.', 'gauge', [['', dbUp]]);
      metric('servitor_redis_up', 'Redis client is ready.', 'gauge', [['', redis.isReady ? 1 : 0]]);
      metric(
        'servitor_notification_channel_configured',
        'A delivery transport is configured for the channel.',
        'gauge',
        (['email', 'webpush'] as const).map((c) => [`{channel="${c}"}`, dispatcher?.channels.includes(c) ? 1 : 0])
      );
      metric(
        'servitor_retention_enforcement_enabled',
        'Lifecycle jobs delete data (1) or only count it as dry runs (0).',
        'gauge',
        [['', process.env.RETENTION_ENFORCEMENT_ENABLED === 'true' ? 1 : 0]]
      );
      lines.push(...ingestMetrics.batches.render(), ...ingestMetrics.samples.render(), ...ingestMetrics.duration.render());
      if (dbUp) {
        // Hosts by time since their last accepted batch, across all tenants.
        const seen = await db.query(
          `SELECT count(*) FILTER (WHERE last_seen_at >= now() - make_interval(secs => $1::float8))::int AS recent,
                  count(*) FILTER (WHERE last_seen_at < now() - make_interval(secs => $1::float8)
                                     AND last_seen_at >= now() - make_interval(secs => $2::float8))::int AS late,
                  count(*) FILTER (WHERE last_seen_at < now() - make_interval(secs => $2::float8))::int AS lost
           FROM hosts`,
          [STALE_AFTER_MS / 1000, OFFLINE_AFTER_MS / 1000]
        );
        const counts = seen.rows[0] as { recent: number; late: number; lost: number };
        metric(
          'servitor_hosts_by_heartbeat',
          'Hosts by time since their last accepted batch: recent (under 5 min), late (5 to 30 min), lost (30 min or more).',
          'gauge',
          (['recent', 'late', 'lost'] as const).map((h) => [`{heartbeat="${h}"}`, counts[h]])
        );
        const intents = await db.query(
          `SELECT channel, status, count(*)::int AS n,
                  COALESCE(EXTRACT(EPOCH FROM now() - min(created_at) FILTER (WHERE status = 'pending')), 0)::float AS oldest
           FROM notification_intents GROUP BY channel, status`
        );
        metric(
          'servitor_notification_intents',
          'Notification intents by channel and status.',
          'gauge',
          intents.rows.map((r) => [`{channel="${r.channel}",status="${r.status}"}`, Number(r.n)])
        );
        metric(
          'servitor_notification_oldest_pending_seconds',
          'Age of the oldest pending notification intent.',
          'gauge',
          intents.rows.filter((r) => r.status === 'pending').map((r) => [`{channel="${r.channel}"}`, Number(r.oldest)])
        );
        const runs = await db.query(
          `SELECT job,
                  COALESCE(EXTRACT(EPOCH FROM max(finished_at) FILTER (WHERE status = 'succeeded' AND NOT dry_run)), 0)::float AS last_ok,
                  count(*) FILTER (WHERE status = 'failed' AND started_at > now() - interval '1 day')::int AS failed_24h
           FROM lifecycle_job_runs GROUP BY job`
        );
        metric(
          'servitor_lifecycle_last_success_timestamp_seconds',
          'Unix time of the last successful non-dry-run lifecycle job, by lifecycle_job.',
          'gauge',
          runs.rows.map((r) => [`{lifecycle_job="${r.job}"}`, Number(r.last_ok)])
        );
        metric(
          'servitor_lifecycle_failed_runs_24h',
          'Failed lifecycle job runs (any tenant) in the last 24 hours, by lifecycle_job.',
          'gauge',
          runs.rows.map((r) => [`{lifecycle_job="${r.job}"}`, Number(r.failed_24h)])
        );
      }
      res.type('text/plain; version=0.0.4').send(`${lines.join('\n')}\n`);
    })
  );

  // --- Telemetry (per-agent credential; dev shared token only in dev) ---

  function devSharedTokenMatches(req: Request): boolean {
    if (!devSharedTokenAllowed()) return false;
    const configured = process.env.AGENT_TOKEN;
    const supplied = parseBearer(req);
    if (!configured || !supplied) return false;
    const expectedHash = createHash('sha256').update(configured).digest();
    const suppliedHash = createHash('sha256').update(supplied).digest();
    return timingSafeEqual(expectedHash, suppliedHash);
  }

  // Counts every telemetry response by result, and times accepted ones.
  function trackTelemetry(_req: Request, res: Response, next: NextFunction): void {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const result = telemetryResult(res.statusCode, res.locals.duplicateBatch === true);
      ingestMetrics.batches.inc(result);
      if (result === 'accepted' || result === 'duplicate') {
        ingestMetrics.duration.observe(Number(process.hrtime.bigint() - started) / 1e9);
      }
    });
    next();
  }

  // Per-agent limit on telemetry batches, so one misbehaving or stolen
  // credential cannot flood the database. Keyed by the credential's hash
  // (agents often share one address behind NAT). A normal agent sends 12 a
  // minute; one draining its spool after an outage gets 429, keeps the rest
  // spooled and sends it over the following minutes. Counted per API
  // instance, like the other rate limits.
  const telemetryPerMinute = Number(process.env.TELEMETRY_RATE_LIMIT_PER_MINUTE ?? 600);
  if (!Number.isInteger(telemetryPerMinute) || telemetryPerMinute < 1) {
    throw new Error('TELEMETRY_RATE_LIMIT_PER_MINUTE must be a whole number of at least 1');
  }
  const telemetryLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: telemetryPerMinute,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => !parseBearer(req),
    keyGenerator: (req) => `telemetry:${sha256Hex(parseBearer(req) ?? '')}`,
    message: { error: 'too_many_requests' }
  });

  app.post(
    '/v1/telemetry',
    trackTelemetry,
    telemetryLimiter,
    asyncHandler(async (req, res) => {
      // A request without a bearer is refused before its body is validated
      // or a database connection is taken.
      const bearer = parseBearer(req);
      if (!bearer) {
        res.status(401).json({ error: 'unauthorized' });
        return;
      }
      const parsed = batchSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload', details: parsed.error.flatten() });
        return;
      }
      const batch = parsed.data;
      const nowMs = Date.now();
      if (!batch.metrics.every((m) => observedAtAcceptable(m.observedAt, nowMs))) {
        res.status(400).json({ error: 'invalid_payload', details: { observedAt: 'out_of_range' } });
        return;
      }
      const client = await db.connect();
      try {
        // Authenticate before writing anything.
        let tenantId: string;
        let isDev = false;
        const credential = await client.query(
          `SELECT id, tenant_id AS "tenantId", host_id AS "hostId", expires_at AS "expiresAt", revoked_at AS "revokedAt"
           FROM agent_credentials WHERE credential_hash = $1`,
          [sha256Hex(bearer)]
        );
        if (credential.rowCount) {
          const row = credential.rows[0];
          if (row.revokedAt || (row.expiresAt && new Date(row.expiresAt as string) <= new Date())) {
            res.status(401).json({ error: 'credential_revoked' });
            return;
          }
          if (row.hostId !== batch.hostId) {
            res.status(403).json({ error: 'host_mismatch' });
            return;
          }
          tenantId = row.tenantId as string;
          await client.query('UPDATE agent_credentials SET last_used_at = now() WHERE id = $1', [row.id]);
        } else if (devSharedTokenMatches(req)) {
          // Isolated dev path only: fixed local-development tenant.
          isDev = true;
          tenantId = LOCAL_DEV_TENANT_ID;
        } else {
          res.status(401).json({ error: 'unauthorized' });
          return;
        }
        void isDev;

        await client.query('BEGIN');
        // A host id that belongs to another tenant is never written to.
        const owner = await hostOwner(client, batch.hostId);
        if (owner && owner !== tenantId) {
          await client.query('ROLLBACK');
          res.status(403).json({ error: 'host_mismatch' });
          return;
        }
        await setTenant(client, tenantId);
        const host = await client.query(
          `INSERT INTO hosts (id, tenant_id, agent_version, last_seen_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT (id) DO UPDATE SET agent_version = EXCLUDED.agent_version, last_seen_at = now()
           WHERE hosts.tenant_id = EXCLUDED.tenant_id
           RETURNING id`,
          [batch.hostId, tenantId, batch.agentVersion]
        );
        if (host.rowCount !== 1) {
          await client.query('ROLLBACK');
          res.status(403).json({ error: 'host_mismatch' });
          return;
        }
        const inserted = await client.query(
          `INSERT INTO metric_batches (batch_id, host_id, sequence)
           VALUES ($1, $2, $3) ON CONFLICT (batch_id) DO NOTHING RETURNING batch_id`,
          [batch.batchId, batch.hostId, batch.sequence]
        );
        if (inserted.rowCount) {
          // One statement for the whole batch rather than a round trip per
          // sample (a batch may hold up to MAX_BATCH_SIZE samples).
          const m = batch.metrics;
          await client.query(
            `INSERT INTO metric_samples (tenant_id, host_id, batch_id, name, value, unit, source, observed_at)
             SELECT $1::uuid, $2::uuid, $3::uuid, s.name, s.value, s.unit, s.source, s.observed_at
             FROM unnest($4::text[], $5::float8[], $6::text[], $7::text[], $8::timestamptz[])
               WITH ORDINALITY AS s(name, value, unit, source, observed_at, ord)
             ORDER BY s.ord`,
            [
              tenantId,
              batch.hostId,
              batch.batchId,
              m.map((x) => x.name),
              m.map((x) => x.value),
              m.map((x) => x.unit),
              m.map((x) => x.source ?? null),
              m.map((x) => x.observedAt)
            ]
          );
        }
        await client.query('COMMIT');
        if (inserted.rowCount) ingestMetrics.samples.inc('', batch.metrics.length);
        res.locals.duplicateBatch = inserted.rowCount === 0;
        // Evaluate alert policies asynchronously (coalesced and bounded):
        // never fail the 202.
        scheduleEvaluation(tenantId);
        res.status(202).json({ accepted: true, duplicate: inserted.rowCount === 0 });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        console.error('telemetry_ingest_failed', error);
        reportError(error, 'ingest');
        res.status(500).json({ error: 'ingestion_failed' });
      } finally {
        client.release();
      }
    })
  );

  app.use(finalErrorHandler);

  return app;
}

export async function start(): Promise<void> {
  const { transports, problems } = transportsFromEnv();
  for (const problem of problems) console.warn('notification_config', problem);
  const dispatcher = new Dispatcher(defaultPool, transports, dispatchOptionsFromEnv());
  console.log('notification_channels', JSON.stringify(dispatcher.channels));
  const app = createApp(defaultPool, { dispatcher });
  const redis = app.get('redis') as ReturnType<typeof createClient>;
  const port = Number(process.env.PORT ?? 8080);
  await redis.connect();
  scheduleOfflineHostChecks(defaultPool, () => dispatcher.kick());
  dispatcher.start(Number(process.env.NOTIFY_DISPATCH_INTERVAL_MS) || 5000);
  scheduleLifecycleJobs();
  const server = app.listen(port, () => console.log(`Servitor API listening on ${port}`));
  onShutdownSignal(() =>
    shutdown({
      server,
      drainApp: app.get('drain') as () => Promise<void>,
      drainDispatcher: () => dispatcher.drain(),
      closeConnections: async () => {
        await Promise.allSettled([redis.quit(), defaultPool.end()]);
      },
      flush: () => flushErrors()
    })
  );
}

/**
 * Retention and due tenant deletions on an interval. Only one instance runs
 * them at a time (PostgreSQL advisory lock). Unless
 * RETENTION_ENFORCEMENT_ENABLED=true the jobs run as dry runs: they count
 * and log what would be deleted, and delete nothing.
 */
function scheduleLifecycleJobs(): void {
  if (process.env.LIFECYCLE_JOBS_ENABLED === 'false') return;
  const intervalMs = Number(process.env.LIFECYCLE_JOB_INTERVAL_MS) || 6 * 60 * 60 * 1000;
  const run = async () => {
    const dryRun = process.env.RETENTION_ENFORCEMENT_ENABLED !== 'true';
    const outcome = await withAdvisoryLock(defaultPool, LIFECYCLE_LOCK_KEY, async () => {
      const retention = await runRetentionForAllTenants(defaultPool, retentionDefaultsFromEnv(), { dryRun });
      const deletions = await runDueTenantDeletions(defaultPool, { dryRun });
      return { retention, deletions };
    });
    if (!outcome) return;
    console.log(
      'lifecycle_jobs',
      JSON.stringify({
        dryRun,
        retentionTenants: outcome.retention.results.length,
        retentionFailures: outcome.retention.failures,
        deletions: outcome.deletions.results.map((r) => ({ tenantId: r.tenantId, counts: r.counts })),
        deletionFailures: outcome.deletions.failures
      })
    );
  };
  // A Sentry cron monitor reports a failed or missed run; the monitor is
  // created on the first check-in, and nothing is sent when Sentry is off.
  const monitorConfig = {
    schedule: { type: 'interval' as const, value: Math.max(1, Math.round(intervalMs / 60_000)), unit: 'minute' as const },
    checkinMargin: 30,
    maxRuntime: 60
  };
  const tick = () =>
    void withMonitor('servitor-lifecycle-jobs', run, monitorConfig).catch((error: unknown) => {
      console.error('lifecycle_jobs_failed', error instanceof Error ? error.message : String(error));
      reportError(error, 'lifecycle');
    });
  setInterval(tick, intervalMs).unref();
  setTimeout(tick, 60_000).unref();
}

const isMain =
  process.argv[1]?.endsWith('server.ts') || process.argv[1]?.endsWith('server.js') || false;
if (isMain) {
  start().catch(async (error: unknown) => {
    console.error('startup_failed', error);
    reportError(error, 'startup');
    await flushErrors();
    process.exit(1);
  });
}
