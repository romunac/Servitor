import { useState } from 'react';
import type { FleetHost, Incident } from '../api';
import { INCIDENT_STATUS, SEVERITY, formatAgo, formatValue, hostLabel, personLabel } from '../format';

type Filter = 'active' | 'resolved';

/** Critical before warning, then newest first. */
export function sortIncidents(incidents: Incident[]): Incident[] {
  const rank = (i: Incident) => (i.severity === 'critical' ? 0 : 1);
  return [...incidents].sort((a, b) => rank(a) - rank(b) || Date.parse(b.openedAt) - Date.parse(a.openedAt));
}

export function SeverityBadge({ severity }: { severity: Incident['severity'] }) {
  const meta = SEVERITY[severity];
  return (
    <span className={`inline-block rounded border px-2 py-0.5 text-xs font-medium ${meta.text} ${meta.border}`}>
      {meta.label}
    </span>
  );
}

export function IncidentsView({
  incidents,
  hosts,
  members,
  meId,
  now,
  onOpen
}: {
  incidents: Incident[];
  hosts: FleetHost[];
  members: ReadonlyMap<string, string>;
  meId: string;
  now: Date;
  onOpen: (incidentId: string) => void;
}) {
  const [filter, setFilter] = useState<Filter>('active');
  const hostById = new Map(hosts.map((h) => [h.id, h]));
  const active = incidents.filter((i) => i.status !== 'resolved');
  const resolved = incidents.filter((i) => i.status === 'resolved');
  const shown = sortIncidents(filter === 'active' ? active : resolved);

  return (
    <section aria-labelledby="incidents-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 id="incidents-title" className="text-2xl font-semibold">
          Incidents
        </h1>
        <div role="group" aria-label="Show" className="flex overflow-hidden rounded border border-line">
          {(
            [
              ['active', `Active (${active.length})`],
              ['resolved', `Resolved (${resolved.length})`]
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
              className={`px-3 py-1.5 text-sm ${filter === id ? 'bg-accent text-ink' : 'text-muted hover:text-text'}`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {shown.length === 0 ? (
        <div className="mt-8 rounded-lg border border-dashed border-line p-8 text-center text-muted">
          {filter === 'active' ? 'No active incidents. Every alert policy is within its thresholds.' : 'No resolved incidents yet.'}
        </div>
      ) : (
        <div className="mt-6 overflow-x-auto rounded-lg border border-line">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead className="bg-panel text-xs uppercase tracking-wider text-muted">
              <tr>
                <th scope="col" className="px-4 py-3 font-medium">Severity</th>
                <th scope="col" className="px-4 py-3 font-medium">Host</th>
                <th scope="col" className="px-4 py-3 font-medium">Reading</th>
                <th scope="col" className="px-4 py-3 font-medium">Status</th>
                <th scope="col" className="px-4 py-3 font-medium">Owner</th>
                <th scope="col" className="px-4 py-3 font-medium">Opened</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((incident) => {
                const host = hostById.get(incident.hostId);
                return (
                  <tr key={incident.id} className="border-t border-line hover:bg-panel-soft">
                    <td className="px-4 py-3">
                      <SeverityBadge severity={incident.severity} />
                    </td>
                    <th scope="row" className="px-4 py-3 font-medium">
                      <button
                        type="button"
                        onClick={() => onOpen(incident.id)}
                        className="text-left underline-offset-4 hover:text-accent hover:underline"
                      >
                        {host ? hostLabel(host) : incident.hostId.slice(0, 8)}
                      </button>
                    </th>
                    <td className="px-4 py-3 font-mono">
                      {incident.metric ? formatValue(incident.metric, incident.currentValue ?? undefined) : '—'}
                    </td>
                    <td className="px-4 py-3">
                      {INCIDENT_STATUS[incident.status]}
                      {incident.status === 'open' && incident.acknowledgedAt && (
                        <span className="text-muted"> · acknowledged</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-muted">
                      {incident.assignedTo ? personLabel(incident.assignedTo, members, meId) : 'Nobody'}
                    </td>
                    <td className="px-4 py-3 text-muted">{formatAgo(incident.openedAt, now)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
