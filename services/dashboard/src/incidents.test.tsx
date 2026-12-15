import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App, routeFromHash } from './App';
import { ApiClient, type FleetSnapshot, type Incident, type IncidentDetail, type Role } from './api';
import { eventText } from './components/IncidentDetailView';
import { sortIncidents } from './components/IncidentsView';
import { MemoryStorage, json, scriptedFetch, type Call } from './testing';

const ACME = '11111111-1111-4111-8111-111111111111';
const HOST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ME = '99999999-9999-4999-8999-999999999999';
const ANA = '88888888-8888-4888-8888-888888888888';
const HOT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const BUSY = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const OLD = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const now = new Date();
const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();

const fleet: FleetSnapshot = {
  tenantId: ACME,
  generatedAt: now.toISOString(),
  counts: { total: 1, healthy: 1, stale: 0, offline: 0, sensor_missing: 0 },
  hosts: [
    {
      id: HOST,
      name: 'rack-a-01',
      agentVersion: '0.2.0',
      lastSeenAt: minutesAgo(1),
      health: 'healthy',
      sensors: { temperature_c: true, cpu_percent: true, memory_percent: true },
      latest: { temperature_c: { value: 88, observedAt: minutesAgo(1) } }
    }
  ]
};

function incident(id: string, overrides: Partial<Incident>): Incident {
  return {
    id,
    tenantId: ACME,
    hostId: HOST,
    ruleKey: `policy:p1:temperature_c`,
    severity: 'warning',
    status: 'open',
    policyId: 'p1',
    policyVersion: 2,
    metric: 'temperature_c',
    currentValue: 81.5,
    acknowledgedBy: null,
    acknowledgedAt: null,
    assignedTo: null,
    openedAt: minutesAgo(30),
    resolvedAt: null,
    ...overrides
  };
}

/** A small in-memory incident API that applies the actions it receives. */
function backend(role: Role) {
  const incidents = new Map<string, IncidentDetail>([
    [
      HOT,
      {
        incident: incident(HOT, { severity: 'critical', currentValue: 92.25, openedAt: minutesAgo(5) }),
        notes: [],
        events: [{ id: 'e1', actorId: null, eventType: 'opened', fromValue: null, toValue: 'critical', createdAt: minutesAgo(5) }]
      }
    ],
    [
      BUSY,
      {
        incident: incident(BUSY, { status: 'in_progress', assignedTo: ANA, openedAt: minutesAgo(60) }),
        notes: [{ id: 'n1', authorId: ANA, body: 'Fan replaced, watching it.', createdAt: minutesAgo(50) }],
        events: [
          { id: 'e2', actorId: null, eventType: 'opened', fromValue: null, toValue: 'warning', createdAt: minutesAgo(60) },
          { id: 'e3', actorId: ANA, eventType: 'assigned', fromValue: null, toValue: ANA, createdAt: minutesAgo(55) }
        ]
      }
    ],
    [OLD, { incident: incident(OLD, { status: 'resolved', resolvedAt: minutesAgo(600) }), notes: [], events: [] }]
  ]);

  return scriptedFetch((call: Call) => {
    const path = new URL(call.url, 'http://x').pathname;
    if (path === '/v1/auth/login') return json(200, { accessToken: 'access', refreshToken: 'refresh', expiresIn: 900 });
    if (path === '/v1/me') return json(200, { user: { id: ME, email: 'me@example.com' }, tenants: [{ id: ACME, name: 'Acme', role }] });
    if (path.endsWith('/fleet')) return json(200, fleet);
    if (path.endsWith('/members')) {
      return json(200, {
        members: [
          { id: ANA, email: 'ana@example.com', role: 'analyst' },
          { id: ME, email: 'me@example.com', role }
        ]
      });
    }
    if (path.endsWith('/incidents')) return json(200, { incidents: [...incidents.values()].map((d) => d.incident) });
    const match = /\/incidents\/([0-9a-f-]{36})(?:\/(\w+))?$/.exec(path);
    const detail = match ? incidents.get(match[1] as string) : undefined;
    if (!detail) return json(404, { error: 'incident_not_found' });
    const action = match?.[2];
    if (!action) return json(200, detail);
    if (role === 'read_only_manager') return json(403, { error: 'forbidden' });
    const at = new Date().toISOString();
    const event = (eventType: IncidentDetail['events'][number]['eventType'], fromValue: string | null, toValue: string | null) =>
      detail.events.push({ id: `e${detail.events.length + 10}`, actorId: ME, eventType, fromValue, toValue, createdAt: at });
    const body = call.body as Record<string, string>;
    switch (action) {
      case 'acknowledge':
        detail.incident = { ...detail.incident, acknowledgedBy: ME, acknowledgedAt: at };
        event('acknowledged', null, null);
        return json(200, { acknowledged: true });
      case 'assign':
        detail.incident = { ...detail.incident, assignedTo: body.userId ?? null, status: 'in_progress' };
        event('assigned', null, body.userId ?? null);
        return json(200, { assigned: true });
      case 'notes':
        detail.notes.push({ id: `n${detail.notes.length + 10}`, authorId: ME, body: body.body ?? '', createdAt: at });
        event('note_added', null, null);
        return json(201, { note: {} });
      case 'severity':
        event('severity_changed', detail.incident.severity, body.severity ?? null);
        detail.incident = { ...detail.incident, severity: body.severity as Incident['severity'] };
        return json(200, { severity: body.severity });
      case 'resolve':
        event('resolved', detail.incident.status, 'resolved');
        detail.incident = { ...detail.incident, status: 'resolved', resolvedAt: at };
        return json(200, { resolved: true });
      default:
        return json(404, { error: 'not_found' });
    }
  });
}

async function signInAndOpenIncidents(fetchImpl: ReturnType<typeof backend>['fetchImpl']) {
  render(<App api={new ApiClient({ fetch: fetchImpl, storage: new MemoryStorage() })} />);
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'me@example.com' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'right-password' } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  });
  const nav = await screen.findByRole('navigation', { name: 'Sections' });
  await waitFor(() => expect(within(nav).getByRole('link', { name: /Incidents/ }).textContent).toContain('2'));
  await act(async () => {
    window.location.hash = '#/incidents';
  });
  await screen.findByRole('heading', { name: 'Incidents' });
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.location.hash = '';
});
afterEach(cleanup);

describe('incidents screen', () => {
  it('lists active incidents critical first, with owners by email, and resolved ones apart', async () => {
    const { fetchImpl } = backend('analyst');
    await signInAndOpenIncidents(fetchImpl);

    const rows = screen.getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0] as HTMLElement).getByText('Critical')).toBeTruthy();
    expect(within(rows[0] as HTMLElement).getByText('92.3°C')).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText('ana@example.com')).toBeTruthy();
    expect(within(rows[1] as HTMLElement).getByText('In progress')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Resolved (1)' }));
    expect(screen.getAllByRole('row').slice(1)).toHaveLength(1);
  });

  it('lets an analyst acknowledge, take, note and resolve an incident', async () => {
    const { calls, fetchImpl } = backend('analyst');
    await signInAndOpenIncidents(fetchImpl);
    fireEvent.click(within(screen.getAllByRole('row')[1] as HTMLElement).getByRole('button', { name: 'rack-a-01' }));
    await screen.findByRole('heading', { name: 'Temperature on rack-a-01' });
    expect(screen.getByText('Opened by the alert policy')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Acknowledge' }));
    });
    await screen.findByText('Acknowledged by you');
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Assign' }));
    });
    await screen.findByText('Assigned to you by you');
    expect(calls.find((c) => c.url.endsWith('/assign'))?.body).toEqual({ userId: ME });

    fireEvent.change(screen.getByLabelText('New note'), { target: { value: 'Cleaning the air filter.' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add note' }));
    });
    await screen.findByText('Cleaning the air filter.');
    expect((screen.getByLabelText('New note') as HTMLTextAreaElement).value).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'Resolve' }));
    expect(calls.some((c) => c.url.endsWith('/resolve'))).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm resolve' }));
    });
    await screen.findByText('Resolved by you');
    expect(screen.queryByRole('button', { name: 'Resolve' })).toBeNull();
    expect(screen.queryByLabelText('New note')).toBeNull();
  });

  it('shows a read-only manager the incident without the controls', async () => {
    const { calls, fetchImpl } = backend('read_only_manager');
    await signInAndOpenIncidents(fetchImpl);
    fireEvent.click(within(screen.getAllByRole('row')[2] as HTMLElement).getByRole('button', { name: 'rack-a-01' }));
    await screen.findByText('Fan replaced, watching it.');
    expect(screen.getByText('Assigned to ana@example.com by ana@example.com')).toBeTruthy();
    expect(screen.getByText('Your role can view incidents but not respond to them.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Acknowledge' })).toBeNull();
    expect(screen.queryByLabelText('New note')).toBeNull();
    expect(calls.some((c) => c.method === 'POST' && c.url.includes('/incidents/'))).toBe(false);
  });
});

describe('incident helpers', () => {
  it('routes hashes to views and ignores malformed ids', () => {
    expect(routeFromHash('')).toEqual({ view: 'fleet' });
    expect(routeFromHash('#/incidents')).toEqual({ view: 'incidents' });
    expect(routeFromHash(`#/incidents/${HOT}`)).toEqual({ view: 'incident', incidentId: HOT });
    expect(routeFromHash(`#/hosts/${HOST}`)).toEqual({ view: 'host', hostId: HOST });
    expect(routeFromHash('#/incidents/not-a-uuid')).toEqual({ view: 'fleet' });
  });

  it('sorts critical before warning, then newest first', () => {
    const sorted = sortIncidents([
      incident('a', { openedAt: minutesAgo(10) }),
      incident('b', { severity: 'critical', openedAt: minutesAgo(90) }),
      incident('c', { openedAt: minutesAgo(1) })
    ]);
    expect(sorted.map((i) => i.id)).toEqual(['b', 'c', 'a']);
  });

  it('says who changed the severity, or that the policy did', () => {
    const who = (id: string | null) => (id === ANA ? 'ana@example.com' : 'someone');
    const base = { id: 'x', fromValue: 'warning', toValue: 'critical', createdAt: now.toISOString() };
    expect(eventText({ ...base, actorId: ANA, eventType: 'severity_changed' }, who)).toBe(
      'Severity changed from warning to critical by ana@example.com'
    );
    expect(eventText({ ...base, actorId: null, eventType: 'severity_changed' }, who)).toBe(
      'Severity changed from warning to critical by the alert policy'
    );
  });
});
