import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from './App';
import { ApiClient, type FleetSnapshot, type Me } from './api';
import { MemoryStorage, json, scriptedFetch, type Call } from './testing';

const ACME = '11111111-1111-4111-8111-111111111111';
const BETA = '22222222-2222-4222-8222-222222222222';
const HOT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DOWN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const now = new Date();
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();

const fleet: FleetSnapshot = {
  tenantId: ACME,
  generatedAt: now.toISOString(),
  counts: { total: 2, healthy: 1, stale: 0, offline: 1, sensor_missing: 0 },
  hosts: [
    {
      id: HOT,
      name: 'rack-a-01',
      agentVersion: '0.2.0',
      lastSeenAt: minutesAgo(1),
      health: 'healthy',
      sensors: { temperature_c: true, cpu_percent: true, memory_percent: true },
      latest: {
        temperature_c: { value: 71.25, observedAt: minutesAgo(1) },
        cpu_percent: { value: 42, observedAt: minutesAgo(1) },
        memory_percent: { value: 63, observedAt: minutesAgo(1) }
      }
    },
    {
      id: DOWN,
      name: 'zz-backup',
      agentVersion: '0.1.0',
      lastSeenAt: minutesAgo(120),
      health: 'offline',
      sensors: { temperature_c: false, cpu_percent: true, memory_percent: true },
      latest: { cpu_percent: { value: 3, observedAt: minutesAgo(120) } }
    }
  ]
};

function me(tenants: Me['tenants']): Me {
  return { user: { id: 'u1', email: 'ops@example.com' }, tenants };
}

function backend(account: Me) {
  return scriptedFetch((call: Call) => {
    if (call.url === '/v1/auth/login') {
      const body = call.body as { password: string };
      return body.password === 'right-password'
        ? json(200, { accessToken: 'access', refreshToken: 'refresh', expiresIn: 900 })
        : json(401, { error: 'invalid_credentials' });
    }
    if (call.url === '/v1/auth/logout') return json(200, { revoked: true });
    if (call.url === '/v1/me') return json(200, account);
    if (call.url.endsWith('/fleet')) return json(200, fleet);
    if (call.url.includes('/history?')) {
      const metric = new URL(call.url, 'http://x').searchParams.get('metric');
      return json(200, {
        hostId: HOT,
        metric,
        unit: metric === 'temperature_c' ? 'celsius' : 'percent',
        from: minutesAgo(24 * 60),
        to: now.toISOString(),
        bucketSeconds: 900,
        points: metric === 'memory_percent' ? [] : [{ start: minutesAgo(30), avg: 70, min: 68, max: 72, count: 15 }]
      });
    }
    return json(404, { error: 'not_found' });
  });
}

async function signIn(password = 'right-password') {
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ops@example.com' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: password } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  });
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.location.hash = '';
});
afterEach(cleanup);

describe('App', () => {
  it('shows an error for a wrong password and stays on the sign-in form', async () => {
    const { fetchImpl } = backend(me([{ id: ACME, name: 'Acme', role: 'analyst' }]));
    render(<App api={new ApiClient({ fetch: fetchImpl, storage: new MemoryStorage() })} />);
    await signIn('wrong');
    expect((await screen.findByRole('alert')).textContent).toContain('do not match');
  });

  it('signs in, opens the only tenant, lists hosts worst first, and opens a host with its charts', async () => {
    const { calls, fetchImpl } = backend(me([{ id: ACME, name: 'Acme', role: 'analyst' }]));
    render(<App api={new ApiClient({ fetch: fetchImpl, storage: new MemoryStorage() })} />);
    await signIn();

    await screen.findByRole('heading', { name: 'Fleet' });
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getAllByRole('rowheader')[0]?.textContent)).toEqual(['zz-backup', 'rack-a-01']);
    expect(within(rows[1] as HTMLElement).getByText('71.3°C')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getAllByText('—')).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'rack-a-01' }));
    await screen.findByRole('heading', { name: 'rack-a-01' });
    await waitFor(() => expect(screen.getAllByRole('img')).toHaveLength(2));
    expect(screen.getByText('No memory samples in this period.')).toBeTruthy();
    const historyCalls = calls.filter((c) => c.url.includes('/history?'));
    expect(historyCalls.map((c) => new URL(c.url, 'http://x').searchParams.get('metric')).sort()).toEqual([
      'cpu_percent',
      'memory_percent',
      'temperature_c'
    ]);

    fireEvent.click(screen.getByRole('button', { name: '7 days' }));
    await waitFor(() => expect(calls.filter((c) => c.url.includes('/history?'))).toHaveLength(6));
    const weekCall = calls.filter((c) => c.url.includes('/history?')).at(-1) as Call;
    const params = new URL(weekCall.url, 'http://x').searchParams;
    const spanDays = (Date.parse(params.get('to') ?? '') - Date.parse(params.get('from') ?? '')) / 86_400_000;
    expect(spanDays).toBe(7);
  });

  it('asks which tenant to open when the user belongs to several', async () => {
    const { fetchImpl } = backend(
      me([
        { id: ACME, name: 'Acme', role: 'analyst' },
        { id: BETA, name: 'Beta', role: 'read_only_manager' }
      ])
    );
    render(<App api={new ApiClient({ fetch: fetchImpl, storage: new MemoryStorage() })} />);
    await signIn();
    await screen.findByRole('heading', { name: 'Choose a tenant' });
    fireEvent.click(screen.getByRole('button', { name: /Acme/ }));
    await screen.findByRole('heading', { name: 'Fleet' });
  });

  it('returns to the sign-in form after signing out', async () => {
    const storage = new MemoryStorage();
    const { calls, fetchImpl } = backend(me([{ id: ACME, name: 'Acme', role: 'analyst' }]));
    render(<App api={new ApiClient({ fetch: fetchImpl, storage })} />);
    await signIn();
    await screen.findByRole('heading', { name: 'Fleet' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    });
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
    expect(storage.getItem('servitor.refreshToken')).toBeNull();
    expect(calls.some((c) => c.url === '/v1/auth/logout')).toBe(true);
  });
});
