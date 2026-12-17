import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App, routeFromHash } from './App';
import { ApiClient, type AlertPolicy, type AlertPolicyInput, type Role } from './api';
import { emptyDraft, formatDuration, validateDraft } from './policyForm';
import { MemoryStorage, json, scriptedFetch, sseResponse, type Call } from './testing';

const ACME = '11111111-1111-4111-8111-111111111111';

function policy(id: string, overrides: Partial<AlertPolicy> = {}): AlertPolicy {
  return {
    id,
    tenantId: ACME,
    name: 'Rack temperature',
    metric: 'temperature_c',
    warningThreshold: 75,
    criticalThreshold: 85,
    sustainedSeconds: 120,
    hysteresis: 2.5,
    enabled: true,
    version: 3,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides
  };
}

/** An in-memory policy API applying the API's own validation. */
function backend(role: Role) {
  const policies = new Map<string, AlertPolicy>([['p1', policy('p1')]]);
  let next = 2;
  return scriptedFetch((call: Call) => {
    const path = new URL(call.url, 'http://x').pathname;
    if (path === '/v1/auth/login') return json(200, { accessToken: 'access', refreshToken: 'refresh', expiresIn: 900 });
    if (path === '/v1/me') return json(200, { user: { id: 'u1', email: 'me@example.com' }, tenants: [{ id: ACME, name: 'Acme', role }] });
    if (path.endsWith('/fleet/stream')) {
      const empty = { tenantId: ACME, generatedAt: new Date().toISOString(), counts: { total: 0, healthy: 0, stale: 0, offline: 0, sensor_missing: 0 }, hosts: [] };
      return sseResponse([`data: ${JSON.stringify(empty)}\n\n`], { keepOpen: true, signal: call.signal });
    }
    if (path.endsWith('/incidents')) return json(200, { incidents: [] });
    if (path.endsWith('/members')) return json(200, { members: [] });
    if (path.endsWith('/policies') && call.method === 'GET') return json(200, { policies: [...policies.values()] });
    if (role !== 'tenant_admin') return json(403, { error: 'forbidden' });
    const input = call.body as AlertPolicyInput;
    if (input.criticalThreshold <= input.warningThreshold) return json(400, { error: 'invalid_policy' });
    if (path.endsWith('/policies') && call.method === 'POST') {
      const created = policy(`p${next++}`, { ...input, version: 1 });
      policies.set(created.id, created);
      return json(201, created);
    }
    const id = /\/policies\/(\w+)$/.exec(path)?.[1] ?? '';
    const current = policies.get(id);
    if (!current || call.method !== 'PATCH') return json(404, { error: 'policy_not_found' });
    policies.set(id, { ...current, ...input, version: current.version + 1 });
    return json(200, policies.get(id));
  });
}

async function openPolicies(role: Role) {
  const scripted = backend(role);
  render(<App api={new ApiClient({ fetch: scripted.fetchImpl, storage: new MemoryStorage() })} />);
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'me@example.com' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'right-password' } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  });
  await screen.findByRole('navigation', { name: 'Sections' });
  await act(async () => {
    window.location.hash = '#/policies';
  });
  await screen.findByRole('heading', { name: 'Alert policies' });
  await screen.findByRole('rowheader', { name: /Rack temperature/ });
  return scripted.calls;
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.location.hash = '';
});
afterEach(cleanup);

describe('alert policies screen', () => {
  it('lists policies with thresholds as set, duration in words, and version', async () => {
    await openPolicies('analyst');
    const row = screen.getAllByRole('row')[1] as HTMLElement;
    expect(within(row).getByText('75°C')).toBeTruthy();
    expect(within(row).getByText('85°C')).toBeTruthy();
    expect(within(row).getByText('2.5°C')).toBeTruthy();
    expect(within(row).getByText('2 min')).toBeTruthy();
    expect(within(row).getByText('v3')).toBeTruthy();
    expect(screen.getByText('Only tenant admins can change alert policies.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'New policy' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Edit/ })).toBeNull();
  });

  it('lets an admin create a policy, showing field errors before sending anything', async () => {
    const calls = await openPolicies('tenant_admin');
    fireEvent.click(screen.getByRole('button', { name: 'New policy' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Busy CPU' } });
    fireEvent.change(screen.getByLabelText('Metric'), { target: { value: 'cpu_percent' } });
    fireEvent.change(screen.getByLabelText('Warning at (%)'), { target: { value: '90' } });
    fireEvent.change(screen.getByLabelText('Critical at (%)'), { target: { value: '80' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    });
    expect(screen.getByText('Must be above the warning threshold.')).toBeTruthy();
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/policies'))).toBe(false);

    fireEvent.change(screen.getByLabelText('Critical at (%)'), { target: { value: '97' } });
    fireEvent.change(screen.getByLabelText('Sustained for (seconds)'), { target: { value: '300' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    });
    await screen.findByRole('rowheader', { name: /Busy CPU/ });
    expect(calls.find((c) => c.method === 'POST' && c.url.endsWith('/policies'))?.body).toEqual({
      name: 'Busy CPU',
      metric: 'cpu_percent',
      warningThreshold: 90,
      criticalThreshold: 97,
      sustainedSeconds: 300,
      hysteresis: 0,
      enabled: true
    });
    expect(screen.queryByRole('button', { name: 'Save policy' })).toBeNull();
  });

  it('lets an admin edit and turn off a policy, sending every field', async () => {
    const calls = await openPolicies('tenant_admin');
    fireEvent.click(screen.getByRole('button', { name: 'Edit Rack temperature' }));
    expect((screen.getByLabelText('Warning at (°C)') as HTMLInputElement).value).toBe('75');
    fireEvent.change(screen.getByLabelText('Warning at (°C)'), { target: { value: '78' } });
    expect(screen.queryByText(/resolves this policy's open incidents/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Metric'), { target: { value: 'cpu_percent' } });
    expect(screen.getByText(/because its metric changes/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Metric'), { target: { value: 'temperature_c' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save policy' }));
    });
    await waitFor(() => expect(screen.getByText('v4')).toBeTruthy());
    expect(screen.getByText('78°C')).toBeTruthy();

    // Turning off resolves open incidents on the server, so it asks first.
    fireEvent.click(screen.getByRole('button', { name: 'Turn off Rack temperature' }));
    expect(screen.getByRole('alertdialog').textContent).toContain('also resolves its open incidents');
    fireEvent.click(screen.getByRole('button', { name: 'Keep it on' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Turn off Rack temperature' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Turn off and resolve' }));
    });
    await waitFor(() => expect(screen.getByText('Off')).toBeTruthy());
    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches).toHaveLength(2);
    expect(patches[1]?.body).toEqual({
      name: 'Rack temperature',
      metric: 'temperature_c',
      warningThreshold: 78,
      criticalThreshold: 85,
      sustainedSeconds: 120,
      hysteresis: 2.5,
      enabled: false
    });
  });
});

describe('policy form rules', () => {
  const draft = (overrides: Partial<ReturnType<typeof emptyDraft>>) => ({ ...emptyDraft(), name: 'P', warningThreshold: '70', criticalThreshold: '80', ...overrides });

  it('accepts a comma as the decimal mark and trims the name', () => {
    expect(validateDraft(draft({ name: '  Hot  ', warningThreshold: '70,5' }))).toEqual({
      input: { name: 'Hot', metric: 'temperature_c', warningThreshold: 70.5, criticalThreshold: 80, sustainedSeconds: 0, hysteresis: 0, enabled: true }
    });
  });

  it('mirrors the API: hysteresis below the gap, whole seconds up to a day', () => {
    expect(validateDraft(draft({ hysteresis: '10' }))).toEqual({ errors: { hysteresis: 'Must be less than the gap between the thresholds (10).' } });
    expect(validateDraft(draft({ hysteresis: '-1' }))).toEqual({ errors: { hysteresis: 'Enter 0 or more.' } });
    expect('errors' in validateDraft(draft({ sustainedSeconds: '1.5' }))).toBe(true);
    expect('errors' in validateDraft(draft({ sustainedSeconds: '86401' }))).toBe(true);
    expect('errors' in validateDraft(draft({ name: ' ' }))).toBe(true);
    expect('errors' in validateDraft(draft({ warningThreshold: 'abc' }))).toBe(true);
  });

  it('says how long a breach must last in words', () => {
    expect(formatDuration(0)).toBe('Immediately');
    expect(formatDuration(45)).toBe('45 s');
    expect(formatDuration(150)).toBe('2 min 30 s');
    expect(formatDuration(300)).toBe('5 min');
    expect(formatDuration(5400)).toBe('1 h 30 min');
    expect(formatDuration(7200)).toBe('2 h');
  });

  it('routes #/policies', () => {
    expect(routeFromHash('#/policies')).toEqual({ view: 'policies' });
  });
});
