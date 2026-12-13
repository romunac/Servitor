import { describe, expect, it } from 'vitest';
import { ApiClient, ApiError, SessionExpiredError } from './api';
import { MemoryStorage, json, scriptedFetch } from './testing';

const TENANT = '11111111-1111-4111-8111-111111111111';
const tokens = (n: number) => ({ accessToken: `access-${n}`, refreshToken: `refresh-${n}`, expiresIn: 900 });

describe('ApiClient', () => {
  it('signs in, keeps only the refresh token in storage, and sends the access token', async () => {
    const storage = new MemoryStorage();
    const { calls, fetchImpl } = scriptedFetch((call) =>
      call.url === '/v1/auth/login' ? json(200, tokens(1)) : json(200, { user: { id: 'u', email: 'a@b.c' }, tenants: [] })
    );
    const api = new ApiClient({ fetch: fetchImpl, storage });
    await api.login('a@b.c', 'secret-password');
    expect(storage.getItem('servitor.refreshToken')).toBe('refresh-1');
    expect(api.hasSession()).toBe(true);
    await api.me();
    expect(calls[1]).toMatchObject({ url: '/v1/me', authorization: 'Bearer access-1' });
  });

  it('reports a wrong password as an ApiError with the API code', async () => {
    const { fetchImpl } = scriptedFetch(() => json(401, { error: 'invalid_credentials' }));
    const api = new ApiClient({ fetch: fetchImpl, storage: new MemoryStorage() });
    await expect(api.login('a@b.c', 'nope')).rejects.toMatchObject({ status: 401, code: 'invalid_credentials' });
  });

  it('refreshes once after a page reload, sharing one refresh between parallel requests', async () => {
    const storage = new MemoryStorage();
    storage.setItem('servitor.refreshToken', 'refresh-0');
    const { calls, fetchImpl } = scriptedFetch((call) =>
      call.url === '/v1/auth/refresh' ? json(200, tokens(1)) : json(200, { ok: true })
    );
    const api = new ApiClient({ fetch: fetchImpl, storage });
    await Promise.all([api.fleet(TENANT), api.me()]);
    expect(calls.filter((c) => c.url === '/v1/auth/refresh')).toHaveLength(1);
    expect(calls.find((c) => c.url === '/v1/auth/refresh')?.body).toEqual({ refreshToken: 'refresh-0' });
    expect(calls.filter((c) => c.url !== '/v1/auth/refresh').every((c) => c.authorization === 'Bearer access-1')).toBe(true);
    expect(storage.getItem('servitor.refreshToken')).toBe('refresh-1');
  });

  it('retries a request once with a new access token after a 401', async () => {
    const storage = new MemoryStorage();
    let fleetCalls = 0;
    const { fetchImpl } = scriptedFetch((call) => {
      if (call.url === '/v1/auth/login') return json(200, tokens(1));
      if (call.url === '/v1/auth/refresh') return json(200, tokens(2));
      fleetCalls += 1;
      return call.authorization === 'Bearer access-2' ? json(200, { hosts: [] }) : json(401, { error: 'unauthorized' });
    });
    const api = new ApiClient({ fetch: fetchImpl, storage });
    await api.login('a@b.c', 'secret-password');
    await expect(api.fleet(TENANT)).resolves.toEqual({ hosts: [] });
    expect(fleetCalls).toBe(2);
  });

  it('ends the session when the refresh token is refused', async () => {
    const storage = new MemoryStorage();
    storage.setItem('servitor.refreshToken', 'revoked');
    const { fetchImpl } = scriptedFetch(() => json(401, { error: 'invalid_refresh_token' }));
    const api = new ApiClient({ fetch: fetchImpl, storage });
    await expect(api.me()).rejects.toBeInstanceOf(SessionExpiredError);
    expect(api.hasSession()).toBe(false);
  });

  it('turns other failures into ApiError without ending the session', async () => {
    const storage = new MemoryStorage();
    const { fetchImpl } = scriptedFetch((call) =>
      call.url === '/v1/auth/login' ? json(200, tokens(1)) : json(403, { error: 'forbidden' })
    );
    const api = new ApiClient({ fetch: fetchImpl, storage });
    await api.login('a@b.c', 'secret-password');
    const error = await api.fleet(TENANT).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 403, code: 'forbidden' });
    expect(api.hasSession()).toBe(true);
  });

  it('builds the history query with metric and ISO window', async () => {
    const storage = new MemoryStorage();
    const { calls, fetchImpl } = scriptedFetch((call) =>
      call.url === '/v1/auth/login' ? json(200, tokens(1)) : json(200, { points: [] })
    );
    const api = new ApiClient({ fetch: fetchImpl, storage });
    await api.login('a@b.c', 'secret-password');
    await api.history(TENANT, 'host-1', 'cpu_percent', new Date('2026-12-01T00:00:00Z'), new Date('2026-12-02T00:00:00Z'));
    expect(calls[1]?.url).toBe(
      `/v1/tenants/${TENANT}/hosts/host-1/history?metric=cpu_percent&from=2026-12-01T00%3A00%3A00.000Z&to=2026-12-02T00%3A00%3A00.000Z`
    );
  });

  it('logs out locally even when the API cannot be reached', async () => {
    const storage = new MemoryStorage();
    storage.setItem('servitor.refreshToken', 'refresh-1');
    const api = new ApiClient({
      fetch: () => Promise.reject(new TypeError('network down')),
      storage
    });
    await api.logout();
    expect(api.hasSession()).toBe(false);
  });
});
