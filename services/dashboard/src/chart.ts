import type { HistoryPoint } from './api';

// Pure geometry for the history charts, kept apart from React so it can be
// unit tested. The API leaves out buckets without samples; a missing bucket
// must show as a gap in the line, never as a straight line across it.

export interface ChartBox {
  width: number;
  height: number;
}

export interface ChartGeometry {
  /** One SVG path per run of consecutive buckets: the average line. */
  lines: string[];
  /** One closed SVG path per run: the min–max band. */
  bands: string[];
  /** Runs of a single bucket, drawn as dots because a line needs two points. */
  dots: { x: number; y: number }[];
  yMin: number;
  yMax: number;
}

/** Split points into runs with no missing bucket between neighbours. */
export function segments(points: HistoryPoint[], bucketSeconds: number): HistoryPoint[][] {
  const bucketMs = bucketSeconds * 1000;
  const runs: HistoryPoint[][] = [];
  let current: HistoryPoint[] = [];
  let previousStart: number | null = null;
  for (const point of points) {
    const start = Date.parse(point.start);
    if (previousStart !== null && start - previousStart > bucketMs) {
      runs.push(current);
      current = [];
    }
    current.push(point);
    previousStart = start;
  }
  if (current.length) runs.push(current);
  return runs;
}

/** Y range covering every min and max, padded, and pinned to [0, 100] for percentages. */
export function yDomain(points: HistoryPoint[], percent: boolean): [number, number] {
  if (percent) return [0, 100];
  if (!points.length) return [0, 1];
  let low = Math.min(...points.map((p) => p.min));
  let high = Math.max(...points.map((p) => p.max));
  if (high - low < 2) {
    const mid = (high + low) / 2;
    low = mid - 1;
    high = mid + 1;
  }
  const pad = (high - low) * 0.1;
  return [Math.floor(low - pad), Math.ceil(high + pad)];
}

const round = (n: number): number => Math.round(n * 10) / 10;

export function chartGeometry(
  points: HistoryPoint[],
  bucketSeconds: number,
  from: Date,
  to: Date,
  box: ChartBox,
  percent: boolean
): ChartGeometry {
  const [yMin, yMax] = yDomain(points, percent);
  const t0 = from.getTime();
  const span = Math.max(1, to.getTime() - t0);
  const halfBucket = (bucketSeconds * 1000) / 2;
  // Plot each bucket at its middle, so the last bucket does not sit on its start.
  const x = (p: HistoryPoint): number => round(((Date.parse(p.start) + halfBucket - t0) / span) * box.width);
  const y = (v: number): number => round(box.height - ((v - yMin) / (yMax - yMin)) * box.height);

  const geometry: ChartGeometry = { lines: [], bands: [], dots: [], yMin, yMax };
  for (const run of segments(points, bucketSeconds)) {
    const first = run[0];
    if (!first) continue;
    if (run.length === 1) {
      geometry.dots.push({ x: x(first), y: y(first.avg) });
      continue;
    }
    geometry.lines.push(run.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p)} ${y(p.avg)}`).join(' '));
    const upper = run.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p)} ${y(p.max)}`);
    const lower = [...run].reverse().map((p) => `L${x(p)} ${y(p.min)}`);
    geometry.bands.push([...upper, ...lower, 'Z'].join(' '));
  }
  return geometry;
}
