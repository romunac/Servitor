import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from './App';
import { ApiClient, ApiError, SessionExpiredError, parseSse, type FleetSnapshot } from './api';
import { runLiveFleet, type LiveMode } from './liveFleet';
import { MemoryStorage, json, scriptedFetch, sseResponse, type Call } from './testing';

const ACME = '11111111-1111-4111-8111-111111111111';
const HOST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function snapshot(temperature: number): FleetSnapshot {
  const now = new Date().toISOString();
  return {
    tenantId: ACME,
    generatedAt: now,
    counts: { total: 1, healthy: 1, stale: 0, offline: 0, sensor_missing: 0 },
    hosts: [
      {
        id: HOST,
        name: 'rack-a-01',
        agentVersion: '0.2.0',
        lastSeenAt: now,
        health: 'healthy',
        sensors: { temperature_c: true, cpu_percent: true, memory_percent: true },
        latest: { temperature_c: { value: temperature, observedAt: now } }
      }
    ]
  };
}

const frame = (s: FleetSnapshot) => `data: ${JSON.stringify(s)}\n\n`;
const end = (reason: string) => `event: end\ndata: ${JSON.stringify({ reason })}\n\n`;

function signedInClient(route: (call: Call) => Response) {
  const storage = new MemoryStorage();
  storage.setItem('servitor.refreshToken', 'refresh-0');
  const scripted = scriptedFetch((call) =>
    call.url === '/v1/auth/refresh' ? json(200, { accessToken: 'access', refreshToken: 'refresh-1', expiresIn: 900 }) : route(call)
  );
  return { api: new ApiClient({ fetch: scripted.fetchImpl, storage }), calls: scripted.calls };
}

describe('parseSse', () => {
  it('splits complete events and keeps the unfinished rest', () => {
    const { events, rest } = parseSse('data: {"a":1}\n\n: keep-alive comment\n\nevent: end\ndata: {"reason":"x"}\n\ndata: par');
    expect(events).toEqual([
      { event: 'message', data: '{"a":1}' },
      { event: 'end', data: '{"reason":"x"}' }
    ]);
    expect(rest).toBe('data: par');
  });

  it('handles CRLF line ends, a CR split from its LF, and multi-line data', () => {
    const first = parseSse('data: one\r\ndata: two\r');
    expect(first.events).toEqual([]);
    const second = parseSse(`${first.rest}\n\r\n`);
    expect(second.events).toEqual([{ event: 'message', data: 'one\ntwo' }]);
    expect(second.rest).toBe('');
  });
});

describe('ApiClient.streamFleet', () => {
  it('delivers each snapshot, even split across chunks, and returns the end reason', async () => {
    const text = frame(snapshot(50)) + frame(snapshot(51)) + end('token_expired');
    const { api, calls } = signedInClient(() => sseResponse([text.slice(0, 30), text.slice(30, 200), text.slice(200)]));
    const seen: number[] = [];
    const reason = await api.streamFleet(
      ACME,
      (s) => seen.push(s.hosts[0]?.latest.temperature_c?.value ?? NaN),
      new AbortController().signal
    );
    expect(seen).toEqual([50, 51]);
    expect(reason).toBe('token_expired');
    const stream = calls.find((c) => c.url.endsWith('/fleet/stream'));
    expect(stream?.authorization).toBe('Bearer access');
  });

  it('refreshes the token once on a 401 and reports a refused stream as an ApiError', async () => {
    let attempts = 0;
    const { api } = signedInClient(() => {
      attempts += 1;
      return attempts === 1 ? json(401, { error: 'unauthorized' }) : json(429, { error: 'too_many_streams' });
    });
    await expect(api.streamFleet(ACME, () => undefined, new AbortController().signal)).rejects.toMatchObject({
      status: 429,
      code: 'too_many_streams'
    });
    expect(attempts).toBe(2);
  });
});

describe('runLiveFleet', () => {
  it('reconnects at once when the token expires, falls back to a fetch when the stream fails, and stops on forbidden', async () => {
    let streams = 0;
    const { api, calls } = signedInClient((call) => {
      if (call.url.endsWith('/fleet')) return json(200, snapshot(70));
      streams += 1;
      if (streams === 1) return sseResponse([frame(snapshot(60)), end('token_expired')]);
      if (streams === 2) return json(503, { error: 'unavailable' });
      return sseResponse([end('forbidden')]);
    });
    const seen: number[] = [];
    const modes: LiveMode[] = [];
    const errors: [unknown, boolean][] = [];
    await runLiveFleet(
      api,
      ACME,
      {
        onSnapshot: (s) => seen.push(s.hosts[0]?.latest.temperature_c?.value ?? NaN),
        onMode: (m) => modes.push(m),
        onError: (e, final) => errors.push([e, final])
      },
      new AbortController().signal,
      [0]
    );
    expect(streams).toBe(3);
    expect(seen).toEqual([60, 70]);
    expect(modes).toEqual(['connecting', 'live', 'reconnecting']);
    expect(calls.filter((c) => c.url.endsWith('/fleet'))).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.[0]).toBeInstanceOf(ApiError);
    expect(errors[0]?.[1]).toBe(true);
  });

  it('stops when the session has expired', async () => {
    const storage = new MemoryStorage();
    storage.setItem('servitor.refreshToken', 'revoked');
    const { fetchImpl } = scriptedFetch(() => json(401, { error: 'invalid_refresh_token' }));
    const errors: unknown[] = [];
    await runLiveFleet(
      new ApiClient({ fetch: fetchImpl, storage }),
      ACME,
      { onSnapshot: () => undefined, onMode: () => undefined, onError: (e) => errors.push(e) },
      new AbortController().signal,
      [0]
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(SessionExpiredError);
  });

  it('ends promptly when aborted while waiting to retry', async () => {
    const { api } = signedInClient(() => json(503, { error: 'unavailable' }));
    const controller = new AbortController();
    const run = runLiveFleet(api, ACME, { onSnapshot: () => undefined, onMode: () => undefined, onError: () => undefined }, controller.signal, [60_000]);
    await new Promise((r) => setTimeout(r, 10));
    controller.abort();
    await expect(run).resolves.toBeUndefined();
  });
});

describe('live fleet view', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.location.hash = '';
  });
  afterEach(cleanup);

  it('shows Live and the newest reading as snapshots arrive', async () => {
    const { fetchImpl } = scriptedFetch((call) => {
      if (call.url === '/v1/auth/login') return json(200, { accessToken: 'access', refreshToken: 'refresh', expiresIn: 900 });
      if (call.url === '/v1/me') return json(200, { user: { id: 'u1', email: 'ops@example.com' }, tenants: [{ id: ACME, name: 'Acme', role: 'analyst' }] });
      if (call.url.endsWith('/fleet/stream')) {
        return sseResponse([frame(snapshot(40)), frame(snapshot(41.5))], { keepOpen: true, signal: call.signal });
      }
      if (call.url.endsWith('/incidents')) return json(200, { incidents: [] });
      if (call.url.endsWith('/members')) return json(200, { members: [] });
      return json(404, { error: 'not_found' });
    });
    render(<App api={new ApiClient({ fetch: fetchImpl, storage: new MemoryStorage() })} />);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ops@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'right-password' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    });
    expect(await screen.findByText('41.5°C')).toBeTruthy();
    expect(screen.getByText('Live')).toBeTruthy();
  });
});
