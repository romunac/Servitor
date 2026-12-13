import { useEffect, useState } from 'react';
import type { ApiClient, MetricHistory, MetricName } from '../api';
import { chartGeometry } from '../chart';
import { METRICS, formatValue } from '../format';

const BOX = { width: 600, height: 160 };

function axisTime(date: Date, rangeMs: number): string {
  return rangeMs <= 24 * 60 * 60 * 1000
    ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

export function MetricChart({
  api,
  tenantId,
  hostId,
  metric,
  from,
  to,
  onError
}: {
  api: ApiClient;
  tenantId: string;
  hostId: string;
  metric: MetricName;
  from: Date;
  to: Date;
  onError: (error: unknown) => void;
}) {
  const [history, setHistory] = useState<MetricHistory | null>(null);
  const [failed, setFailed] = useState(false);
  const fromMs = from.getTime();
  const toMs = to.getTime();

  useEffect(() => {
    let cancelled = false;
    setHistory(null);
    setFailed(false);
    api
      .history(tenantId, hostId, metric, new Date(fromMs), new Date(toMs))
      .then((next) => {
        if (!cancelled) setHistory(next);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setFailed(true);
        onError(caught);
      });
    return () => {
      cancelled = true;
    };
  }, [api, tenantId, hostId, metric, fromMs, toMs, onError]);

  const meta = METRICS[metric];
  const titleId = `chart-${metric}`;
  const latest = history?.points.at(-1);

  return (
    <figure className="rounded-lg border border-line bg-panel p-4" aria-labelledby={titleId}>
      <figcaption className="flex items-baseline justify-between">
        <span id={titleId} className="text-sm uppercase tracking-wider text-muted">
          {meta.label}
        </span>
        <span className="font-mono text-lg">{latest ? formatValue(metric, latest.avg) : ''}</span>
      </figcaption>
      {failed ? (
        <p className="py-12 text-center text-sm text-danger">Could not load this chart.</p>
      ) : !history ? (
        <p className="py-12 text-center text-sm text-muted">Loading…</p>
      ) : history.points.length === 0 ? (
        <p className="py-12 text-center text-sm text-muted">No {meta.label.toLowerCase()} samples in this period.</p>
      ) : (
        <ChartSvg history={history} metric={metric} />
      )}
    </figure>
  );
}

function ChartSvg({ history, metric }: { history: MetricHistory; metric: MetricName }) {
  const from = new Date(history.from);
  const to = new Date(history.to);
  const geometry = chartGeometry(history.points, history.bucketSeconds, from, to, BOX, history.unit === 'percent');
  const rangeMs = to.getTime() - from.getTime();
  const bucketMinutes = Math.round(history.bucketSeconds / 60);
  return (
    <div className="mt-3">
      <div className="flex gap-2">
        <div className="flex h-40 flex-col justify-between font-mono text-[10px] text-muted" aria-hidden="true">
          <span>{formatValue(metric, geometry.yMax)}</span>
          <span>{formatValue(metric, geometry.yMin)}</span>
        </div>
        <svg
          viewBox={`0 0 ${BOX.width} ${BOX.height}`}
          preserveAspectRatio="none"
          className="h-40 w-full overflow-visible"
          role="img"
          aria-label={`${METRICS[metric].label} from ${from.toLocaleString()} to ${to.toLocaleString()}, average per ${bucketMinutes}-minute interval with minimum and maximum band. Gaps mean no samples.`}
        >
          <line x1="0" y1={BOX.height} x2={BOX.width} y2={BOX.height} className="stroke-line" vectorEffect="non-scaling-stroke" />
          <line x1="0" y1="0" x2={BOX.width} y2="0" className="stroke-line" vectorEffect="non-scaling-stroke" />
          {geometry.bands.map((d) => (
            <path key={`band-${d}`} d={d} className="fill-accent/15" />
          ))}
          {geometry.lines.map((d) => (
            <path key={`line-${d}`} d={d} fill="none" className="stroke-accent" strokeWidth="2" vectorEffect="non-scaling-stroke" />
          ))}
          {geometry.dots.map((dot) => (
            <circle key={`${dot.x}-${dot.y}`} cx={dot.x} cy={dot.y} r="2.5" className="fill-accent" />
          ))}
        </svg>
      </div>
      <div className="mt-1 flex justify-between pl-10 font-mono text-[10px] text-muted" aria-hidden="true">
        <span>{axisTime(from, rangeMs)}</span>
        <span>{axisTime(to, rangeMs)}</span>
      </div>
    </div>
  );
}
