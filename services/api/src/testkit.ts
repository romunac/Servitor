// Shared helpers for the delivery and lifecycle integration tests. They run
// against a real PostgreSQL database (DATABASE_URL, default servitor_test).
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { hashPassword, signJwt } from './auth.js';

/**
 * The integration tests TRUNCATE every table. Refuse any database whose name
 * does not end in _test, so a DATABASE_URL picked up from services/api/.env
 * (the development database) is never wiped by `npm test`.
 */
export function testDatabaseUrl(url = process.env.DATABASE_URL): string {
  const resolved = url ?? 'postgres://servitor:servitor-local-only@localhost:5432/servitor_test';
  const name = decodeURIComponent(new URL(resolved).pathname.replace(/^\//, ''));
  if (!name.endsWith('_test')) {
    throw new Error(
      `Refusing to run the integration tests against database "${name}": they delete every row. ` +
        'Point DATABASE_URL at a database whose name ends in _test (for example servitor_test).'
    );
  }
  return resolved;
}

export const DATABASE_URL = testDatabaseUrl();
export const JWT_SECRET = 'test-jwt-secret-for-delivery-lifecycle';

export const MIGRATIONS = ['001_initial.sql', '002_identity.sql', '003_dashboard.sql', '004_delivery_lifecycle.sql', '005_hot_path_indexes.sql'];

export async function applyMigrations(pool: pg.Pool): Promise<void> {
  for (const name of MIGRATIONS) {
    const path = fileURLToPath(new URL(`./migrations/${name}`, import.meta.url));
    await pool.query(await readFile(path, 'utf8'));
  }
}

export async function resetDb(pool: pg.Pool): Promise<void> {
  await pool.query(
    'TRUNCATE lifecycle_job_runs, tenant_deletion_requests, tenant_retention_policies, webpush_subscriptions, notification_attempts, notification_intents, incident_notes, incident_events, alert_policy_versions, alert_policies, refresh_tokens, tenant_memberships, users, agent_credentials, enrollment_tokens, audit_events, metric_samples, metric_batches, incidents, hosts, tenants RESTART IDENTITY CASCADE'
  );
}

export interface TenantFixture {
  tenantId: string;
  adminId: string;
  adminEmail: string;
  adminToken: string;
  analystId: string;
  analystEmail: string;
  readOnlyId: string;
}

export async function addUser(pool: pg.Pool, tenantId: string, role: string, email = `${role}-${randomUUID()}@example.com`): Promise<{ id: string; email: string; token: string }> {
  const id = randomUUID();
  await pool.query('INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)', [id, email, hashPassword('password-one')]);
  await pool.query('INSERT INTO tenant_memberships (tenant_id, user_id, role) VALUES ($1, $2, $3)', [tenantId, id, role]);
  return { id, email, token: signJwt(id, email, JWT_SECRET) };
}

export async function makeTenant(pool: pg.Pool, name = 'Acme'): Promise<TenantFixture> {
  const tenantId = randomUUID();
  await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, name]);
  const admin = await addUser(pool, tenantId, 'tenant_admin');
  const analyst = await addUser(pool, tenantId, 'analyst');
  const readOnly = await addUser(pool, tenantId, 'read_only_manager');
  return {
    tenantId,
    adminId: admin.id,
    adminEmail: admin.email,
    adminToken: admin.token,
    analystId: analyst.id,
    analystEmail: analyst.email,
    readOnlyId: readOnly.id
  };
}

export async function makeHost(pool: pg.Pool, tenantId: string, name = 'rack-1'): Promise<string> {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO hosts (id, tenant_id, name, agent_version, last_seen_at) VALUES ($1, $2, $3, 'test', now())`,
    [id, tenantId, name]
  );
  return id;
}

/** An open incident with one pending intent per channel, as the evaluator records them. */
export async function makeIncidentWithIntents(
  pool: pg.Pool,
  tenantId: string,
  hostId: string,
  severity: 'warning' | 'critical' = 'critical'
): Promise<{ incidentId: string; intents: Record<string, string> }> {
  const incident = await pool.query(
    `INSERT INTO incidents (tenant_id, host_id, rule_key, severity, status, metric, current_value)
     VALUES ($1, $2, $3, $4, 'open', 'temperature_c', 91.5) RETURNING id`,
    [tenantId, hostId, `test:${randomUUID()}`, severity]
  );
  const incidentId = incident.rows[0].id as string;
  const intents: Record<string, string> = {};
  for (const channel of ['email', 'webpush']) {
    const r = await pool.query(
      `INSERT INTO notification_intents (tenant_id, incident_id, channel, dedup_key) VALUES ($1, $2, $3, $4) RETURNING id`,
      [tenantId, incidentId, channel, `${incidentId}:${severity}`]
    );
    intents[channel] = r.rows[0].id as string;
  }
  return { incidentId, intents };
}

export interface ReqOut {
  status: number;
  json: Record<string, unknown>;
  text: string;
}

export async function request(baseUrl: string, method: string, path: string, body?: unknown, token?: string): Promise<ReqOut> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${baseUrl}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = {};
  }
  return { status: res.status, json, text };
}
