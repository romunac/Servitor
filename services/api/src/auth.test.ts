import test from 'node:test';
import assert from 'node:assert/strict';
import {
  devSharedTokenAllowed,
  hashPassword,
  hasRole,
  matchesHash,
  randomToken,
  sha256Hex,
  signJwt,
  verifyJwt,
  verifyPassword
} from './auth.js';

test('random tokens are unique and only their hash is stored', () => {
  const a = randomToken();
  const b = randomToken();
  assert.notEqual(a, b);
  assert.equal(sha256Hex(a).length, 64);
  assert.equal(matchesHash(a, sha256Hex(a)), true);
  assert.equal(matchesHash(b, sha256Hex(a)), false);
  assert.equal(matchesHash('wrong', sha256Hex(a)), false);
});

test('password hashing verifies the right password and rejects others', () => {
  const hash = hashPassword('correct horse battery staple');
  assert.notEqual(hash, 'correct horse battery staple');
  assert.equal(hash.startsWith('scrypt$'), true);
  assert.equal(verifyPassword('correct horse battery staple', hash), true);
  assert.equal(verifyPassword('wrong password', hash), false);
  assert.equal(verifyPassword('correct horse battery staple', 'not-a-hash'), false);
});

test('JWT round-trips, rejects tampering and expiry', () => {
  const secret = 'test-secret';
  const token = signJwt('user-1', 'a@example.com', secret);
  const payload = verifyJwt(token, secret);
  assert.ok(payload);
  assert.equal(payload?.sub, 'user-1');
  assert.equal(payload?.email, 'a@example.com');
  // Wrong secret.
  assert.equal(verifyJwt(token, 'other-secret'), null);
  // Tampered payload.
  const parts = token.split('.');
  const tampered = `${parts[0]}.${Buffer.from(JSON.stringify({ sub: 'user-2' })).toString('base64url')}.${parts[2]}`;
  assert.equal(verifyJwt(tampered, secret), null);
  // Expired token (issued 20 minutes ago, 15-minute TTL).
  const old = signJwt('user-1', 'a@example.com', secret, Math.floor(Date.now() / 1000) - 20 * 60);
  assert.equal(verifyJwt(old, secret), null);
});

test('RBAC ranks tenant_admin above analyst above read_only_manager', () => {
  assert.equal(hasRole('tenant_admin', 'tenant_admin'), true);
  assert.equal(hasRole('tenant_admin', 'analyst'), true);
  assert.equal(hasRole('analyst', 'tenant_admin'), false);
  assert.equal(hasRole('analyst', 'read_only_manager'), true);
  assert.equal(hasRole('read_only_manager', 'analyst'), false);
  assert.equal(hasRole('read_only_manager', 'read_only_manager'), true);
});

test('dev shared token is allowed only in development with the explicit opt-in', () => {
  assert.equal(devSharedTokenAllowed({ NODE_ENV: 'development', ALLOW_DEV_SHARED_TOKEN: 'true' }), true);
  assert.equal(devSharedTokenAllowed({ NODE_ENV: 'development', ALLOW_DEV_SHARED_TOKEN: 'false' }), false);
  assert.equal(devSharedTokenAllowed({ NODE_ENV: 'development' }), false);
  assert.equal(devSharedTokenAllowed({ NODE_ENV: 'production', ALLOW_DEV_SHARED_TOKEN: 'true' }), false);
  assert.equal(devSharedTokenAllowed({ NODE_ENV: 'test', ALLOW_DEV_SHARED_TOKEN: 'true' }), false);
});
