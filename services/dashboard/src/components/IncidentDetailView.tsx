import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  ApiError,
  SessionExpiredError,
  type ApiClient,
  type FleetHost,
  type IncidentDetail,
  type IncidentEvent,
  type Member,
  type Severity
} from '../api';
import { INCIDENT_STATUS, METRICS, formatDateTime, formatValue, hostLabel, personLabel } from '../format';
import { SeverityBadge } from './IncidentsView';

function actionMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 403) return 'Your role cannot change incidents in this tenant.';
    if (error.code === 'invalid_state') return 'This incident is already resolved.';
    if (error.code === 'assignee_not_member') return 'That person is no longer a member of this tenant.';
    return `The API refused the change (${error.code}).`;
  }
  return 'Could not reach the Servitor API. Try again.';
}

export function eventText(event: IncidentEvent, who: (id: string | null) => string): string {
  const actor = who(event.actorId);
  switch (event.eventType) {
    case 'opened':
      return 'Opened by the alert policy';
    case 'acknowledged':
      return `Acknowledged by ${actor}`;
    case 'assigned':
      return `Assigned to ${who(event.toValue)} by ${actor}`;
    case 'severity_changed':
      return `Severity changed from ${event.fromValue ?? '?'} to ${event.toValue ?? '?'} by ${event.actorId ? actor : 'the alert policy'}`;
    case 'note_added':
      return `Note added by ${actor}`;
    case 'resolved':
      return `Resolved by ${actor}`;
    case 'recovered':
      return 'Recovered: the reading went back below the warning threshold';
    default:
      return event.eventType;
  }
}

export function IncidentDetailView({
  api,
  tenantId,
  incidentId,
  canAct,
  members,
  meId,
  hosts,
  onBack,
  onChanged,
  onError
}: {
  api: ApiClient;
  tenantId: string;
  incidentId: string;
  canAct: boolean;
  members: Member[];
  meId: string;
  hosts: FleetHost[];
  onBack: () => void;
  onChanged: () => void;
  onError: (error: unknown) => void;
}) {
  const [detail, setDetail] = useState<IncidentDetail | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [assignee, setAssignee] = useState(meId);
  const [confirmResolve, setConfirmResolve] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api
      .incident(tenantId, incidentId)
      .then((next) => {
        if (cancelled) return;
        setDetail(next);
        setLoadError(null);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setLoadError(caught);
        onError(caught);
      });
    return () => {
      cancelled = true;
    };
  }, [api, tenantId, incidentId, tick, onError]);

  const run = useCallback(
    async (change: () => Promise<unknown>) => {
      setBusy(true);
      setActionError(null);
      try {
        await change();
        setTick((t) => t + 1);
        onChanged();
        return true;
      } catch (caught) {
        if (caught instanceof SessionExpiredError) onError(caught);
        else setActionError(actionMessage(caught));
        return false;
      } finally {
        setBusy(false);
        setConfirmResolve(false);
      }
    },
    [onChanged, onError]
  );

  const names = new Map(members.map((m) => [m.id, m.email]));
  const who = (id: string | null) => personLabel(id, names, meId);

  if (!detail) {
    if (loadError && !(loadError instanceof SessionExpiredError)) {
      const missing = loadError instanceof ApiError && loadError.status === 404;
      return (
        <div role="alert">
          <p className="text-danger">{missing ? 'This incident does not exist in this tenant.' : 'Could not load the incident.'}</p>
          <button type="button" onClick={onBack} className="mt-2 text-sm text-accent">
            ← Incidents
          </button>
        </div>
      );
    }
    return <p className="text-muted">Loading the incident…</p>;
  }

  const { incident, notes, events } = detail;
  const host = hosts.find((h) => h.id === incident.hostId);
  const resolved = incident.status === 'resolved';
  const otherSeverity: Severity = incident.severity === 'critical' ? 'warning' : 'critical';

  async function submitNote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = note.trim();
    if (!body) return;
    if (await run(() => api.addIncidentNote(tenantId, incident.id, body))) setNote('');
  }

  return (
    <section aria-labelledby="incident-title">
      <button type="button" onClick={onBack} className="text-sm text-muted hover:text-accent">
        ← Incidents
      </button>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <SeverityBadge severity={incident.severity} />
        <h1 id="incident-title" className="text-2xl font-semibold">
          {incident.metric ? METRICS[incident.metric].label : 'Incident'} on {host ? hostLabel(host) : incident.hostId.slice(0, 8)}
        </h1>
      </div>

      <dl className="mt-6 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Fact label="Status" value={INCIDENT_STATUS[incident.status]} />
        <Fact
          label="Reading when evaluated"
          value={incident.metric ? formatValue(incident.metric, incident.currentValue ?? undefined) : '—'}
          mono
        />
        <Fact label="Owner" value={incident.assignedTo ? who(incident.assignedTo) : 'Nobody'} />
        <Fact
          label="Acknowledged"
          value={incident.acknowledgedAt ? `${who(incident.acknowledgedBy)}, ${formatDateTime(incident.acknowledgedAt)}` : 'Not yet'}
        />
        <Fact label="Opened" value={formatDateTime(incident.openedAt)} />
        {incident.resolvedAt && <Fact label="Resolved" value={formatDateTime(incident.resolvedAt)} />}
        {incident.policyVersion !== null && <Fact label="Policy version" value={String(incident.policyVersion)} />}
      </dl>
      {host && (
        <a href={`#/hosts/${host.id}`} className="mt-3 inline-block text-sm text-accent">
          View {hostLabel(host)} history →
        </a>
      )}

      {canAct && !resolved && (
        <div className="mt-8 rounded-lg border border-line bg-panel p-4">
          <h2 className="text-sm uppercase tracking-wider text-muted">Respond</h2>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            {!incident.acknowledgedAt && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(() => api.acknowledgeIncident(tenantId, incident.id))}
                className="rounded bg-accent px-3 py-1.5 text-sm font-semibold text-ink disabled:opacity-60"
              >
                Acknowledge
              </button>
            )}
            <label className="flex items-center gap-2 text-sm">
              <span className="text-muted">Assign to</span>
              <select
                value={assignee}
                onChange={(e) => setAssignee(e.target.value)}
                className="rounded border border-line bg-ink px-2 py-1"
              >
                {!members.some((m) => m.id === meId) && <option value={meId}>you</option>}
                {members
                  .filter((m) => m.role !== 'read_only_manager')
                  .map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.id === meId ? `you (${m.email})` : m.email}
                    </option>
                  ))}
              </select>
            </label>
            <button
              type="button"
              disabled={busy || assignee === incident.assignedTo}
              onClick={() => void run(() => api.assignIncident(tenantId, incident.id, assignee))}
              className="rounded border border-line px-3 py-1.5 text-sm hover:border-accent disabled:opacity-60"
            >
              Assign
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(() => api.setIncidentSeverity(tenantId, incident.id, otherSeverity))}
              className="rounded border border-line px-3 py-1.5 text-sm hover:border-accent disabled:opacity-60"
            >
              Mark as {otherSeverity}
            </button>
            {confirmResolve ? (
              <span className="flex items-center gap-2 text-sm">
                <span className="text-warn">Resolving cannot be undone.</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void run(() => api.resolveIncident(tenantId, incident.id))}
                  className="rounded bg-danger px-3 py-1.5 font-semibold text-ink disabled:opacity-60"
                >
                  Confirm resolve
                </button>
                <button type="button" onClick={() => setConfirmResolve(false)} className="text-muted hover:text-text">
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => setConfirmResolve(true)}
                className="rounded border border-danger/50 px-3 py-1.5 text-sm text-danger hover:bg-danger/10 disabled:opacity-60"
              >
                Resolve
              </button>
            )}
          </div>
          {actionError && (
            <p role="alert" className="mt-3 text-sm text-danger">
              {actionError}
            </p>
          )}
        </div>
      )}
      {!canAct && !resolved && (
        <p className="mt-6 text-sm text-muted">Your role can view incidents but not respond to them.</p>
      )}

      <div className="mt-8 grid gap-6 lg:grid-cols-2">
        <section aria-labelledby="notes-title">
          <h2 id="notes-title" className="text-lg font-semibold">
            Notes
          </h2>
          {notes.length === 0 ? (
            <p className="mt-2 text-sm text-muted">No notes yet.</p>
          ) : (
            <ol className="mt-3 space-y-3">
              {notes.map((n) => (
                <li key={n.id} className="rounded-lg border border-line bg-panel p-3">
                  <p className="whitespace-pre-wrap text-sm">{n.body}</p>
                  <p className="mt-2 text-xs text-muted">
                    {who(n.authorId)} · {formatDateTime(n.createdAt)}
                  </p>
                </li>
              ))}
            </ol>
          )}
          {canAct && !resolved && (
            <form onSubmit={submitNote} className="mt-3">
              <label htmlFor="note" className="sr-only">
                New note
              </label>
              <textarea
                id="note"
                value={note}
                maxLength={4000}
                rows={3}
                onChange={(e) => setNote(e.target.value)}
                placeholder="What did you find or do?"
                className="w-full rounded border border-line bg-ink px-3 py-2 text-sm outline-none focus:border-accent"
              />
              <button
                type="submit"
                disabled={busy || !note.trim()}
                className="mt-2 rounded border border-line px-3 py-1.5 text-sm hover:border-accent disabled:opacity-60"
              >
                Add note
              </button>
            </form>
          )}
        </section>
        <section aria-labelledby="timeline-title">
          <h2 id="timeline-title" className="text-lg font-semibold">
            Timeline
          </h2>
          <ol className="mt-3 space-y-2 border-l border-line pl-4">
            {events.map((e) => (
              <li key={e.id} className="text-sm">
                <p>{eventText(e, who)}</p>
                <p className="text-xs text-muted">{formatDateTime(e.createdAt)}</p>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </section>
  );
}

function Fact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="rounded-lg border border-line bg-panel p-3">
      <dt className="text-xs uppercase tracking-wider text-muted">{label}</dt>
      <dd className={`mt-1 ${mono ? 'font-mono' : ''}`}>{value}</dd>
    </div>
  );
}
