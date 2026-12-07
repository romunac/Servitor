import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createClient } from 'redis';
import { z } from 'zod';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  ENROLLMENT_TOKEN_TTL_SECONDS,
  LOCAL_DEV_TENANT_ID,
  devSharedTokenAllowed,
  devSharedTokenWarning,
  hashPassword,
  hasRole,
  isRole,
  matchesHash,
  randomToken,
  sha256Hex,
  signJwt,
  verifyJwt,
  verifyPassword,
  type Role
} from './auth.js';
import { pool as defaultPool } from './store.js';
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

const uuidSchema = z.string().uuid();
const tenantIdSchema = z.string().uuid();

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

const metric = z.object({
  name: z.enum(['temperature_c', 'cpu_percent', 'memory_percent']),
  value: z.number().finite(),
  unit: z.enum(['celsius', 'percent']),
  source: z.string().min(1).max(100).optional(),
  observedAt: z.string().datetime({ offset: true })
});
function makeBatchSchema(maxBatch: number) {
  return z.object({
    hostId: z.string().uuid(),
    agentVersion: z.string().min(1).max(40),
    sequence: z.number().int().nonnegative(),
    batchId: z.string().uuid(),
    metrics: z.array(metric).min(1).max(maxBatch)
  });
}

const registerSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(200),
  tenantId: z.string().uuid().optional(),
  tenantName: z.string().min(1).max(200).optional(),
  role: z.enum(['tenant_admin', 'analyst', 'read_only_manager']).optional()
});
const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(200)
});
const refreshSchema = z.object({ refreshToken: z.string().min(1) });
const enrollmentCreateSchema = z.object({
  tenantId: tenantIdSchema,
  hostId: uuidSchema
});
const enrollSchema = z.object({
  enrollmentToken: z.string().min(1),
  hostId: uuidSchema,
  agentVersion: z.string().min(1).max(40).optional()
});
const tenantBodySchema = z.object({ tenantId: tenantIdSchema });
const createUserSchema = z.object({
  tenantId: tenantIdSchema,
  email: z.string().email().max(254),
  password: z.string().min(8).max(200),
  role: z.enum(['tenant_admin', 'analyst', 'read_only_manager'])
});

export interface CreateAppOptions {
  jwtSecret?: string;
}

export function createApp(db: Db = defaultPool, options: CreateAppOptions = {}): express.Express {
  const jwtSecret = options.jwtSecret ?? getJwtSecret();
  const app = express();
  const redis = createClient({ url: process.env.REDIS_URL });
  const batchSchema = makeBatchSchema(Number(process.env.MAX_BATCH_SIZE ?? 250));

  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb', strict: true }));
  app.set('redis', redis);

  const devWarning = devSharedTokenWarning();
  if (devWarning) console.warn(devWarning);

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

  async function issueTokens(client: pg.PoolClient, userId: string, email: string) {
    const accessToken = signJwt(userId, email, jwtSecret);
    const refreshToken = randomToken();
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000);
    await client.query(
      `INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
      [userId, sha256Hex(refreshToken), expiresAt]
    );
    return { accessToken, refreshToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS };
  }

  // --- Health / readiness ---

  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/ready', async (_req, res) => {
    try {
      await db.query('SELECT 1');
      if (!redis.isReady) throw new Error('Redis is not ready');
      res.json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'not_ready' });
    }
  });

  // --- User auth endpoints ---

  app.post(
    '/v1/auth/register',
    asyncHandler(async (req, res) => {
      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload', details: parsed.error.flatten() });
        return;
      }
      const { email, password, tenantId, tenantName, role } = parsed.data;
      const client = await db.connect();
      try {
        const userCount = await client.query('SELECT count(*)::int AS n FROM users');
        if (userCount.rows[0].n === 0) {
          // Bootstrap: the first user becomes tenant_admin of a new tenant.
          await client.query('BEGIN');
          const tenant = await client.query(
            'INSERT INTO tenants (name) VALUES ($1) RETURNING id',
            [tenantName ?? 'Default tenant']
          );
          const newTenantId = tenant.rows[0].id as string;
          const user = await client.query(
            'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
            [email, hashPassword(password)]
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
        // Registration is closed once users exist; a tenant_admin may add
        // users to their own tenant instead.
        if (!tenantId) {
          res.status(403).json({ error: 'registration_closed' });
          return;
        }
        const admin = await requireTenant(req, res, tenantId, 'tenant_admin');
        if (!admin) return;
        await client.query('BEGIN');
        let user = await client.query('SELECT id, email FROM users WHERE email = $1', [email]);
        if (user.rowCount === 0) {
          user = await client.query(
            'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
            [email, hashPassword(password)]
          );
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
    })
  );

  app.post(
    '/v1/auth/login',
    asyncHandler(async (req, res) => {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload', details: parsed.error.flatten() });
        return;
      }
      const { email, password } = parsed.data;
      const client = await db.connect();
      try {
        const found = await client.query('SELECT id, email, password_hash FROM users WHERE email = $1', [email]);
        // Verify against a dummy hash when the user does not exist, so the
        // timing does not reveal whether the email is registered.
        const storedHash = found.rowCount
          ? (found.rows[0].password_hash as string)
          : hashPassword(randomToken());
        if (!found.rowCount || !verifyPassword(password, storedHash)) {
          res.status(401).json({ error: 'invalid_credentials' });
          return;
        }
        const userId = found.rows[0].id as string;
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

  // --- Admin: users, enrollments, agent credentials ---

  app.post(
    '/v1/admin/users',
    asyncHandler(async (req, res) => {
      const parsed = createUserSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload', details: parsed.error.flatten() });
        return;
      }
      const { tenantId, email, password, role } = parsed.data;
      const admin = await requireTenant(req, res, tenantId, 'tenant_admin');
      if (!admin) return;
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        let user = await client.query('SELECT id, email FROM users WHERE email = $1', [email]);
        if (user.rowCount === 0) {
          user = await client.query(
            'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email',
            [email, hashPassword(password)]
          );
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
        if (enrollment.hostId && enrollment.hostId !== hostId) {
          await audit(client, {
            tenantId: enrollment.tenantId as string,
            action: 'enrollment_host_mismatch',
            subjectType: 'enrollment',
            subjectId: enrollment.id as string,
            details: { hostId }
          });
          await client.query('ROLLBACK');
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
        await setTenant(client, tenantId);
        await client.query(
          `INSERT INTO hosts (id, tenant_id, agent_version, last_seen_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT (id) DO UPDATE SET agent_version = EXCLUDED.agent_version, last_seen_at = now()`,
          [hostId, tenantId, agentVersion ?? 'unknown']
        );
        // One active credential per host: revoke any previous one first.
        await client.query(
          'UPDATE agent_credentials SET revoked_at = now() WHERE host_id = $1 AND revoked_at IS NULL',
          [hostId]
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

  app.post(
    '/v1/telemetry',
    asyncHandler(async (req, res) => {
      const parsed = batchSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload', details: parsed.error.flatten() });
        return;
      }
      const batch = parsed.data;
      const client = await db.connect();
      try {
        // Authenticate before writing anything.
        let tenantId: string;
        let isDev = false;
        const bearer = parseBearer(req);
        if (!bearer) {
          res.status(401).json({ error: 'unauthorized' });
          return;
        }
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
        await setTenant(client, tenantId);
        const host = await client.query(
          `INSERT INTO hosts (id, tenant_id, agent_version, last_seen_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT (id) DO UPDATE SET agent_version = EXCLUDED.agent_version, last_seen_at = now()
           RETURNING id`,
          [batch.hostId, tenantId, batch.agentVersion]
        );
        if (host.rowCount !== 1) throw new Error('Host upsert failed');
        const inserted = await client.query(
          `INSERT INTO metric_batches (batch_id, host_id, sequence)
           VALUES ($1, $2, $3) ON CONFLICT (batch_id) DO NOTHING RETURNING batch_id`,
          [batch.batchId, batch.hostId, batch.sequence]
        );
        if (inserted.rowCount) {
          for (const sample of batch.metrics) {
            await client.query(
              `INSERT INTO metric_samples (tenant_id, host_id, batch_id, name, value, unit, source, observed_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [tenantId, batch.hostId, batch.batchId, sample.name, sample.value, sample.unit, sample.source ?? null, sample.observedAt]
            );
          }
        }
        await client.query('COMMIT');
        res.status(202).json({ accepted: true, duplicate: inserted.rowCount === 0 });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        console.error('telemetry_ingest_failed', error);
        res.status(500).json({ error: 'ingestion_failed' });
      } finally {
        client.release();
      }
    })
  );

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error('request_failed', err.message);
    res.status(400).json({ error: 'invalid_request' });
  });

  return app;
}

export async function start(): Promise<void> {
  const app = createApp();
  const redis = app.get('redis') as ReturnType<typeof createClient>;
  const port = Number(process.env.PORT ?? 8080);
  await redis.connect();
  app.listen(port, () => console.log(`Servitor API listening on ${port}`));
}

const isMain =
  process.argv[1]?.endsWith('server.ts') || process.argv[1]?.endsWith('server.js') || false;
if (isMain) {
  start().catch((error) => {
    console.error('startup_failed', error);
    process.exit(1);
  });
}
