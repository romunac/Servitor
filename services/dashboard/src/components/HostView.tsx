import { useState } from 'react';
import type { ApiClient, FleetHost } from '../api';
import { METRICS, METRIC_ORDER, RANGES, formatAgo, formatValue, hostLabel, type TimeRange } from '../format';
import { HealthBadge } from './HealthBadge';
import { MetricChart } from './MetricChart';

export function HostView({
  api,
  tenantId,
  host,
  now,
  onBack,
  onError
}: {
  api: ApiClient;
  tenantId: string;
  host: FleetHost;
  now: Date;
  onBack: () => void;
  onError: (error: unknown) => void;
}) {
  const [range, setRange] = useState<TimeRange>(RANGES[0] as TimeRange);
  // The window is fixed when a range is picked, so charts do not refetch on every render.
  const [windowEnd, setWindowEnd] = useState(() => new Date());
  const from = new Date(windowEnd.getTime() - range.ms);

  function pick(next: TimeRange) {
    setRange(next);
    setWindowEnd(new Date());
  }

  return (
    <section aria-labelledby="host-title">
      <button type="button" onClick={onBack} className="text-sm text-muted hover:text-accent">
        ← Fleet
      </button>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 id="host-title" className="text-2xl font-semibold">
            {hostLabel(host)}
          </h1>
          <p className="mt-1 text-sm text-muted">
            Last seen {formatAgo(host.lastSeenAt, now)} · agent {host.agentVersion}
          </p>
        </div>
        <HealthBadge health={host.health} />
      </div>

      <dl className="mt-6 grid grid-cols-3 gap-3">
        {METRIC_ORDER.map((metric) => (
          <div key={metric} className="rounded-lg border border-line bg-panel p-4">
            <dt className="text-xs uppercase tracking-wider text-muted">{METRICS[metric].label} now</dt>
            <dd className="mt-1 font-mono text-2xl">
              {host.sensors[metric] || host.latest[metric] ? formatValue(metric, host.latest[metric]?.value) : 'No sensor'}
            </dd>
          </div>
        ))}
      </dl>

      <div className="mt-8 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold">History</h2>
        <div role="group" aria-label="Time range" className="flex overflow-hidden rounded border border-line">
          {RANGES.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={option.id === range.id}
              onClick={() => pick(option)}
              className={`px-3 py-1.5 text-sm ${option.id === range.id ? 'bg-accent text-ink' : 'text-muted hover:text-text'}`}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-2 text-xs text-muted">
        The line is the average of each interval and the band its minimum and maximum. A gap means the host sent no samples.
      </p>

      <div className="mt-4 grid gap-4">
        {METRIC_ORDER.map((metric) => (
          <MetricChart
            key={metric}
            api={api}
            tenantId={tenantId}
            hostId={host.id}
            metric={metric}
            from={from}
            to={windowEnd}
            onError={onError}
          />
        ))}
      </div>
    </section>
  );
}
