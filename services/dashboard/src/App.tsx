import { useCallback, useEffect, useState } from 'react';
import { ApiError, SessionExpiredError, type ApiClient, type Me, type TenantMembership } from './api';
import { FleetView } from './components/FleetView';
import { HostView } from './components/HostView';
import { LoginForm } from './components/LoginForm';
import { useFleet } from './useFleet';

type Session = { status: 'checking' } | { status: 'signed_out'; notice?: string } | { status: 'signed_in'; me: Me };

const TENANT_KEY = 'servitor.tenantId';
const HOST_HASH = /^#\/hosts\/([0-9a-f-]{36})$/i;

function hostFromHash(): string | null {
  return HOST_HASH.exec(window.location.hash)?.[1] ?? null;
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
          <TenantDashboard key={tenant.id} api={api} tenant={tenant} onSessionExpired={onSessionExpired} />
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
  onSessionExpired
}: {
  api: ApiClient;
  tenant: TenantMembership;
  onSessionExpired: () => void;
}) {
  const fleet = useFleet(api, tenant.id);
  const now = useNow();
  const [hostId, setHostId] = useState<string | null>(hostFromHash);

  useEffect(() => {
    const sync = () => setHostId(hostFromHash());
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
    if (fleet.error) handleError(fleet.error);
  }, [fleet.error, handleError]);

  if (!fleet.snapshot) {
    if (fleet.error && !(fleet.error instanceof SessionExpiredError)) {
      return <FleetError error={fleet.error} onRetry={fleet.reload} />;
    }
    return <p className="text-muted">Loading the fleet…</p>;
  }

  const host = hostId ? fleet.snapshot.hosts.find((h) => h.id === hostId) : undefined;
  return (
    <>
      {fleet.error !== null && (
        <p role="status" className="mb-4 rounded border border-warn/40 px-4 py-2 text-sm text-warn">
          Could not refresh the fleet. Showing the last snapshot.
        </p>
      )}
      {hostId && !host ? (
        <div>
          <p className="text-muted">This host is not in the {tenant.name} fleet.</p>
          <a href="#" className="mt-2 inline-block text-accent">
            Back to the fleet
          </a>
        </div>
      ) : host ? (
        <HostView
          api={api}
          tenantId={tenant.id}
          host={host}
          now={now}
          onBack={() => {
            window.location.hash = '';
          }}
          onError={handleError}
        />
      ) : (
        <FleetView
          snapshot={fleet.snapshot}
          now={now}
          onOpenHost={(id) => {
            window.location.hash = `#/hosts/${id}`;
          }}
        />
      )}
    </>
  );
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
