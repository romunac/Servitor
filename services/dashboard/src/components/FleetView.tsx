import type { FleetHost, FleetSnapshot } from '../api';
import type { LiveMode } from '../liveFleet';
import { HEALTH, HEALTH_ORDER, METRIC_ORDER, formatAgo, formatValue, hostLabel } from '../format';
import { HealthBadge } from './HealthBadge';

/** Hosts that need attention first, then by name. */
export function sortHosts(hosts: FleetHost[]): FleetHost[] {
  return [...hosts].sort(
    (a, b) =>
      HEALTH_ORDER.indexOf(a.health) - HEALTH_ORDER.indexOf(b.health) || hostLabel(a).localeCompare(hostLabel(b))
  );
}

export function LiveStatus({ mode, generatedAt, now }: { mode: LiveMode; generatedAt: string; now: Date }) {
  if (mode === 'live') {
    return (
      <p className="flex items-center gap-2 font-mono text-xs text-accent" role="status">
        <span className="h-2 w-2 animate-pulse rounded-full bg-accent" aria-hidden="true" />
        Live
      </p>
    );
  }
  return (
    <p className="font-mono text-xs text-warn" role="status">
      {mode === 'connecting' ? 'Connecting…' : 'Reconnecting…'} updated {formatAgo(generatedAt, now)}
    </p>
  );
}

export function FleetView({
  snapshot,
  now,
  liveMode,
  onOpenHost
}: {
  snapshot: FleetSnapshot;
  now: Date;
  liveMode: LiveMode;
  onOpenHost: (hostId: string) => void;
}) {
  const hosts = sortHosts(snapshot.hosts);
  return (
    <section aria-labelledby="fleet-title">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 id="fleet-title" className="text-2xl font-semibold">
          Fleet
        </h1>
        <LiveStatus mode={liveMode} generatedAt={snapshot.generatedAt} now={now} />
      </div>

      <dl className="mt-6 grid grid-cols-2 gap-3 md:grid-cols-5">
        <div className="rounded-lg border border-line bg-panel p-4">
          <dt className="text-xs uppercase tracking-wider text-muted">Hosts</dt>
          <dd className="mt-1 text-3xl font-semibold">{snapshot.counts.total}</dd>
        </div>
        {HEALTH_ORDER.map((state) => (
          <div key={state} className="rounded-lg border border-line bg-panel p-4">
            <dt className={`text-xs uppercase tracking-wider ${HEALTH[state].text}`}>{HEALTH[state].label}</dt>
            <dd className="mt-1 text-3xl font-semibold">{snapshot.counts[state]}</dd>
          </div>
        ))}
      </dl>

      {hosts.length === 0 ? (
        <div className="mt-8 rounded-lg border border-dashed border-line p-8 text-center text-muted">
          <p className="text-text">No hosts yet.</p>
          <p className="mt-2 text-sm">
            Enrol an agent with an enrollment token, and the host appears here after its first batch of telemetry.
          </p>
        </div>
      ) : (
        <div className="mt-8 overflow-x-auto rounded-lg border border-line">
          <table className="w-full min-w-[720px] text-left text-sm">
            <thead className="bg-panel text-xs uppercase tracking-wider text-muted">
              <tr>
                <th scope="col" className="px-4 py-3 font-medium">Host</th>
                <th scope="col" className="px-4 py-3 font-medium">Health</th>
                <th scope="col" className="px-4 py-3 font-medium">Temperature</th>
                <th scope="col" className="px-4 py-3 font-medium">CPU</th>
                <th scope="col" className="px-4 py-3 font-medium">Memory</th>
                <th scope="col" className="px-4 py-3 font-medium">Last seen</th>
                <th scope="col" className="px-4 py-3 font-medium">Agent</th>
              </tr>
            </thead>
            <tbody>
              {hosts.map((host) => (
                <tr key={host.id} className="border-t border-line hover:bg-panel-soft">
                  <th scope="row" className="px-4 py-3 font-medium">
                    <button
                      type="button"
                      onClick={() => onOpenHost(host.id)}
                      className="text-left text-text underline-offset-4 hover:text-accent hover:underline"
                    >
                      {hostLabel(host)}
                    </button>
                  </th>
                  <td className="px-4 py-3">
                    <HealthBadge health={host.health} />
                  </td>
                  {METRIC_ORDER.map((metric) => (
                    <td key={metric} className="px-4 py-3 font-mono">
                      {formatValue(metric, host.latest[metric]?.value)}
                    </td>
                  ))}
                  <td className="px-4 py-3 text-muted">{formatAgo(host.lastSeenAt, now)}</td>
                  <td className="px-4 py-3 font-mono text-muted">{host.agentVersion}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
