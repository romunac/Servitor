import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import {
  ApiError,
  SessionExpiredError,
  type ApiClient,
  type FleetSnapshot,
  type Incident,
  type Me,
  type Member,
  type TenantMembership
} from './api';
import { FleetView } from './components/FleetView';
import { HostView } from './components/HostView';
import { IncidentDetailView } from './components/IncidentDetailView';
import { IncidentsView } from './components/IncidentsView';
import { LoginForm } from './components/LoginForm';
import { PoliciesView } from './components/PoliciesView';
import { useLiveFleet, type LiveMode } from './liveFleet';
import { useIncidents, useMembers, type Polled } from './useFleet';

type Session = { status: 'checking' } | { status: 'signed_out'; notice?: string } | { status: 'signed_in'; me: Me };

const TENANT_KEY = 'servitor.tenantId';
type Route =
  | { view: 'fleet' }
  | { view: 'host'; hostId: string }
  | { view: 'incidents' }
  | { view: 'incident'; incidentId: string }
  | { view: 'policies' };

const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';
const HOST_HASH = new RegExp(`^#/hosts/${UUID}$`, 'i');
const INCIDENT_HASH = new RegExp(`^#/incidents/${UUID}$`, 'i');

export function routeFromHash(hash: string): Route {
  const host = HOST_HASH.exec(hash)?.[1];
  if (host) return { view: 'host', hostId: host };
  const incident = INCIDENT_HASH.exec(hash)?.[1];
  if (incident) return { view: 'incident', incidentId: incident };
  if (hash === '#/incidents') return { view: 'incidents' };
  if (hash === '#/policies') return { view: 'policies' };
  return { view: 'fleet' };
}

function go(hash: string): void {
  window.location.hash = hash;
}

function useNow(intervalMs = 30_000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function App({ api }: { api: ApiClient }) {
  const [session, setSession] = useState<Session>(() =>
    api.hasSession() ? { status: 'checking' } : { status: 'signed_out' }
  );

  const loadMe = useCallback(async () => {
    try {
      setSession({ status: 'signed_in', me: await api.me() });
    } catch (error) {
      setSession({
        status: 'signed_out',
        notice: error instanceof SessionExpiredError ? undefined : 'Could not load your account. Sign in again.'
      });
    }
  }, [api]);

  useEffect(() => {
    if (session.status === 'checking') void loadMe();
  }, [session.status, loadMe]);

  const expire = useCallback(() => setSession({ status: 'signed_out', notice: 'Your session ended. Sign in again.' }), []);

  if (session.status === 'checking') {
    return <p className="p-8 text-muted">Loading…</p>;
  }
  if (session.status === 'signed_out') {
    return (
      <>
        {session.notice && (
          <p role="status" className="bg-panel px-6 py-3 text-center text-sm text-warn">
            {session.notice}
          </p>
        )}
        <LoginForm
          onLogin={async (email, password) => {
            await api.login(email, password);
            await loadMe();
          }}
        />
      </>
    );
  }
  return (
    <SignedIn
      api={api}
      me={session.me}
      onSignOut={() => {
        void api.logout();
        setSession({ status: 'signed_out' });
      }}
      onSessionExpired={expire}
    />
  );
}

function SignedIn({
  api,
  me,
  onSignOut,
  onSessionExpired
}: {
  api: ApiClient;
  me: Me;
  onSignOut: () => void;
  onSessionExpired: () => void;
}) {
  const [tenantId, setTenantId] = useState<string | null>(() => {
    const saved = window.sessionStorage.getItem(TENANT_KEY);
    if (saved && me.tenants.some((t) => t.id === saved)) return saved;
    return me.tenants.length === 1 ? (me.tenants[0] as TenantMembership).id : null;
  });

  function chooseTenant(id: string) {
    window.sessionStorage.setItem(TENANT_KEY, id);
    window.location.hash = '';
    setTenantId(id);
  }

  const tenant = me.tenants.find((t) => t.id === tenantId) ?? null;

  return (
    <div className="min-h-screen">
      <header className="border-b border-line">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-6 py-4">
          <span className="font-semibold tracking-tight">
            Servitor<span className="text-accent">.</span>
          </span>
          <div className="flex flex-wrap items-center gap-4 text-sm text-muted">
            {me.tenants.length > 1 && tenant && (
              <label className="flex items-center gap-2">
                <span>Tenant</span>
                <select
                  value={tenant.id}
                  onChange={(e) => chooseTenant(e.target.value)}
                  className="rounded border border-line bg-ink px-2 py-1 text-text"
                >
                  {me.tenants.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {me.tenants.length === 1 && tenant && <span>{tenant.name}</span>}
            <span>{me.user.email}</span>
            <button type="button" onClick={onSignOut} className="hover:text-accent">
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-6 py-8">
        {me.tenants.length === 0 ? (
          <p className="text-muted">Your account is not a member of any tenant yet. Ask a tenant admin to add you.</p>
        ) : !tenant ? (
          <TenantPicker tenants={me.tenants} onPick={chooseTenant} />
        ) : (
          <TenantDashboard
            key={tenant.id}
            api={api}
            tenant={tenant}
            meId={me.user.id}
            onSessionExpired={onSessionExpired}
          />
        )}
      </main>
    </div>
  );
}

function TenantPicker({ tenants, onPick }: { tenants: TenantMembership[]; onPick: (id: string) => void }) {
  return (
    <section aria-labelledby="pick-title">
      <h1 id="pick-title" className="text-2xl font-semibold">
        Choose a tenant
      </h1>
      <ul className="mt-6 grid gap-3 sm:grid-cols-2">
        {tenants.map((t) => (
          <li key={t.id}>
            <button
              type="button"
              onClick={() => onPick(t.id)}
              className="w-full rounded-lg border border-line bg-panel p-4 text-left hover:border-accent"
            >
              <span className="block font-medium">{t.name}</span>
              <span className="text-sm text-muted">{t.role.replaceAll('_', ' ')}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function TenantDashboard({
  api,
  tenant,
  meId,
  onSessionExpired
}: {
  api: ApiClient;
  tenant: TenantMembership;
  meId: string;
  onSessionExpired: () => void;
}) {
  const fleet = useLiveFleet(api, tenant.id);
  const incidents = useIncidents(api, tenant.id);
  const members = useMembers(api, tenant.id);
  const now = useNow();
  const [route, setRoute] = useState<Route>(() => routeFromHash(window.location.hash));

  useEffect(() => {
    const sync = () => setRoute(routeFromHash(window.location.hash));
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);

  const handleError = useCallback(
    (error: unknown) => {
      if (error instanceof SessionExpiredError) onSessionExpired();
    },
    [onSessionExpired]
  );

  useEffect(() => {
    for (const error of [fleet.error, incidents.error, members.error]) if (error) handleError(error);
  }, [fleet.error, incidents.error, members.error, handleError]);

  if (!fleet.data) {
    if (fleet.error && !(fleet.error instanceof SessionExpiredError)) {
      return <FleetError error={fleet.error} onRetry={fleet.restart} />;
    }
    return <p className="text-muted">Loading the fleet…</p>;
  }

  const snapshot = fleet.data;
  const memberList = members.data ?? [];
  const memberNames = new Map(memberList.map((m) => [m.id, m.email]));
  const activeIncidents = (incidents.data ?? []).filter((i) => i.status !== 'resolved').length;
  const onIncidents = route.view === 'incidents' || route.view === 'incident';
  const onPolicies = route.view === 'policies';

  return (
    <>
      <nav aria-label="Sections" className="mb-6 flex gap-1 border-b border-line">
        <NavLink href="#" current={!onIncidents && !onPolicies}>
          Fleet
        </NavLink>
        <NavLink href="#/incidents" current={onIncidents}>
          Incidents
          {activeIncidents > 0 && (
            <span className="ml-2 rounded-full bg-danger px-2 py-0.5 text-xs font-semibold text-ink">{activeIncidents}</span>
          )}
        </NavLink>
        <NavLink href="#/policies" current={onPolicies}>
          Policies
        </NavLink>
      </nav>
      {fleet.error !== null && fleet.mode !== 'live' && (
        <p role="status" className="mb-4 rounded border border-warn/40 px-4 py-2 text-sm text-warn">
          Could not reach the Servitor API. Showing the last snapshot and trying again.
        </p>
      )}
      <RouteView
        route={route}
        api={api}
        tenant={tenant}
        meId={meId}
        now={now}
        snapshot={snapshot}
        liveMode={fleet.mode}
        incidents={incidents}
        members={memberList}
        memberNames={memberNames}
        onError={handleError}
      />
    </>
  );
}

function NavLink({ href, current, children }: { href: string; current: boolean; children: ReactNode }) {
  return (
    <a
      href={href}
      aria-current={current ? 'page' : undefined}
      className={`-mb-px flex items-center border-b-2 px-4 py-2 text-sm ${
        current ? 'border-accent text-text' : 'border-transparent text-muted hover:text-text'
      }`}
    >
      {children}
    </a>
  );
}

function RouteView({
  route,
  api,
  tenant,
  meId,
  now,
  snapshot,
  liveMode,
  incidents,
  members,
  memberNames,
  onError
}: {
  route: Route;
  api: ApiClient;
  tenant: TenantMembership;
  meId: string;
  now: Date;
  snapshot: FleetSnapshot;
  liveMode: LiveMode;
  incidents: Polled<Incident[]>;
  members: Member[];
  memberNames: ReadonlyMap<string, string>;
  onError: (error: unknown) => void;
}) {
  switch (route.view) {
    case 'host': {
      const host = snapshot.hosts.find((h) => h.id === route.hostId);
      if (!host) {
        return (
          <div>
            <p className="text-muted">This host is not in the {tenant.name} fleet.</p>
            <a href="#" className="mt-2 inline-block text-accent">
              Back to the fleet
            </a>
          </div>
        );
      }
      return <HostView api={api} tenantId={tenant.id} host={host} now={now} onBack={() => go('')} onError={onError} />;
    }
    case 'incidents':
      if (!incidents.data) {
        return incidents.error && !(incidents.error instanceof SessionExpiredError) ? (
          <div role="alert">
            <p className="text-danger">Could not load incidents from the Servitor API.</p>
            <button type="button" onClick={incidents.reload} className="mt-2 text-sm text-accent">
              Try again
            </button>
          </div>
        ) : (
          <p className="text-muted">Loading incidents…</p>
        );
      }
      return (
        <IncidentsView
          incidents={incidents.data}
          hosts={snapshot.hosts}
          members={memberNames}
          meId={meId}
          now={now}
          onOpen={(id) => go(`#/incidents/${id}`)}
        />
      );
    case 'incident':
      return (
        <IncidentDetailView
          key={route.incidentId}
          api={api}
          tenantId={tenant.id}
          incidentId={route.incidentId}
          canAct={tenant.role !== 'read_only_manager'}
          members={members}
          meId={meId}
          hosts={snapshot.hosts}
          onBack={() => go('#/incidents')}
          onChanged={incidents.reload}
          onError={onError}
        />
      );
    case 'policies':
      return <PoliciesView api={api} tenantId={tenant.id} canEdit={tenant.role === 'tenant_admin'} onError={onError} />;
    case 'fleet':
      return <FleetView snapshot={snapshot} now={now} liveMode={liveMode} onOpenHost={(id) => go(`#/hosts/${id}`)} />;
  }
}

function FleetError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const message =
    error instanceof ApiError && error.status === 403
      ? 'Your role cannot view this tenant’s fleet.'
      : 'Could not load the fleet from the Servitor API.';
  return (
    <div role="alert" className="rounded-lg border border-danger/40 p-6">
      <p className="text-danger">{message}</p>
      <button type="button" onClick={onRetry} className="mt-3 text-sm text-accent">
        Try again
      </button>
    </div>
  );
}
