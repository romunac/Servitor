import { createHash, createHmac, randomBytes, scrypt, scryptSync, timingSafeEqual, type ScryptOptions } from 'node:crypto';

// Pure, dependency-free auth helpers for issue #7. No secrets are logged
// here; callers must never put tokens or password hashes in audit details
// or log lines.

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes
export const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const ENROLLMENT_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes
export const LOCAL_DEV_TENANT_ID = '00000000-0000-4000-8000-000000000001';

export type Role = 'tenant_admin' | 'analyst' | 'read_only_manager';

export const ROLES: Role[] = ['tenant_admin', 'analyst', 'read_only_manager'];

const ROLE_RANK: Record<Role, number> = {
  read_only_manager: 1,
  analyst: 2,
  tenant_admin: 3
};

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as string[]).includes(value);
}

/** True when `role` is at least as privileged as `required`. */
export function hasRole(role: Role, required: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[required];
}

/**
 * The form an email address is stored and looked up in. Mailbox names are
 * case-insensitive in practice, and without this "Ana@x.io" and "ana@x.io"
 * could become two accounts, or a user could be locked out by a capital
 * letter. Accounts stored before this rule keep their original spelling and
 * are found with lower(email).
 */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** A single-use / long-lived bearer token. Only its SHA-256 hash is stored. */
export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

/** Constant-time comparison of a presented token against a stored hash. */
export function matchesHash(presented: string, storedHash: string): boolean {
  return safeEqualHex(sha256Hex(presented), storedHash);
}

// --- Passwords (scrypt, stdlib only; no new dependency) ---

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

// Upper bounds for scrypt parameters read back from a stored hash, so a
// tampered row cannot make verification allocate unbounded memory.
const SCRYPT_MAX_N = 1 << 20;
const SCRYPT_MAX_R = 32;
const SCRYPT_MAX_P = 16;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

function scryptAsync(password: string, salt: Buffer, keylen: number, options: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (error, key) => (error ? reject(error) : resolve(key)));
  });
}

function parseStoredHash(stored: string): { n: number; r: number; p: number; salt: Buffer; key: Buffer } | null {
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (![n, r, p].every(Number.isSafeInteger)) return null;
  if (n < 2 || n > SCRYPT_MAX_N || (n & (n - 1)) !== 0) return null;
  if (r < 1 || r > SCRYPT_MAX_R || p < 1 || p > SCRYPT_MAX_P) return null;
  return { n, r, p, salt: Buffer.from(parts[4], 'base64'), key: Buffer.from(parts[5], 'base64') };
}

/**
 * Async scrypt hash: runs on the libuv thread pool instead of blocking the
 * event loop for every request (use this in request handlers).
 */
export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

/** Async counterpart of verifyPassword (non-blocking). */
export async function verifyPasswordAsync(password: string, stored: string): Promise<boolean> {
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  try {
    const key = await scryptAsync(password, parsed.salt, SCRYPT_KEYLEN, {
      N: parsed.n,
      r: parsed.r,
      p: parsed.p,
      maxmem: SCRYPT_MAXMEM
    });
    return key.length === parsed.key.length && timingSafeEqual(key, parsed.key);
  } catch {
    return false;
  }
}

export function verifyPassword(password: string, stored: string): boolean {
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;
  try {
    const key = scryptSync(password, parsed.salt, SCRYPT_KEYLEN, {
      N: parsed.n,
      r: parsed.r,
      p: parsed.p,
      maxmem: SCRYPT_MAXMEM
    });
    return key.length === parsed.key.length && timingSafeEqual(key, parsed.key);
  } catch {
    return false;
  }
}

// --- JWT (HS256, stdlib only) ---

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function base64urlDecode(input: string): unknown {
  return JSON.parse(Buffer.from(input, 'base64url').toString('utf8'));
}

export interface JwtPayload {
  sub: string;
  email: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
}

export function signJwt(
  userId: string,
  email: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): string {
  const header = base64urlJson({ alg: 'HS256', typ: 'JWT' });
  const payload = base64urlJson({
    sub: userId,
    email,
    iss: 'servitor',
    aud: 'servitor-api',
    iat: nowSeconds,
    exp: nowSeconds + ACCESS_TOKEN_TTL_SECONDS
  });
  const signature = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

export function verifyJwt(
  token: string,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): JwtPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts;
  const expected = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  if (!safeEqualHex(signature, expected)) return null;
  let decoded: unknown;
  try {
    decoded = base64urlDecode(payload);
  } catch {
    return null;
  }
  if (typeof decoded !== 'object' || decoded === null) return null;
  const p = decoded as Record<string, unknown>;
  if (p.iss !== 'servitor' || p.aud !== 'servitor-api') return null;
  if (typeof p.sub !== 'string' || typeof p.email !== 'string') return null;
  if (typeof p.exp !== 'number' || typeof p.iat !== 'number') return null;
  if (p.exp <= nowSeconds) return null;
  return p as unknown as JwtPayload;
}

// --- Dev shared-token isolation ---

/** The shared AGENT_TOKEN is accepted only in dev with an explicit opt-in. */
export function devSharedTokenAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'development' && env.ALLOW_DEV_SHARED_TOKEN === 'true';
}

export function devSharedTokenWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  if (!devSharedTokenAllowed(env)) return null;
  return 'WARNING: dev shared AGENT_TOKEN is enabled (NODE_ENV=development, ALLOW_DEV_SHARED_TOKEN=true). Local-development tenant only; never expose this API to the internet.';
}
