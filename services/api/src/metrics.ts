// In-process Prometheus counters and histograms for /metrics. They cover what
// the database cannot answer afterwards, such as how long ingestion took and
// how many batches were refused. Each API instance keeps its own values;
// Prometheus sums them across instances. Label values must be fixed strings
// chosen by the code, never tenant, host or user data.

type Labels = Record<string, string>;

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function formatLabels(labels: Labels): string {
  const parts = Object.entries(labels).map(([k, v]) => `${k}="${escapeLabel(v)}"`);
  return parts.length ? `{${parts.join(',')}}` : '';
}

/** A monotonic counter, optionally split by one label. */
export class Counter {
  private readonly values = new Map<string, number>();

  constructor(
    readonly name: string,
    readonly help: string,
    readonly label?: { name: string; values: readonly string[] }
  ) {
    // Pre-declare every label value so a rate() over 0 -> 1 works from the start.
    for (const v of label?.values ?? ['']) this.values.set(v, 0);
  }

  inc(labelValue = '', by = 1): void {
    if (!this.values.has(labelValue)) throw new Error(`${this.name}: unknown label value ${labelValue}`);
    if (!(by >= 0)) throw new Error(`${this.name}: counters only go up`);
    this.values.set(labelValue, (this.values.get(labelValue) ?? 0) + by);
  }

  get(labelValue = ''): number {
    return this.values.get(labelValue) ?? 0;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    for (const [v, n] of this.values) {
      lines.push(`${this.name}${this.label ? formatLabels({ [this.label.name]: v }) : ''} ${n}`);
    }
    return lines;
  }
}

/** A cumulative histogram of observations in seconds. */
export class Histogram {
  private readonly counts: number[];
  private sum = 0;
  private count = 0;

  constructor(
    readonly name: string,
    readonly help: string,
    readonly buckets: readonly number[]
  ) {
    if (buckets.some((b, i) => i > 0 && b <= buckets[i - 1])) throw new Error(`${name}: buckets must increase`);
    this.counts = buckets.map(() => 0);
  }

  observe(value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    this.sum += value;
    this.count += 1;
    this.buckets.forEach((b, i) => {
      if (value <= b) this.counts[i] += 1;
    });
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    this.buckets.forEach((b, i) => lines.push(`${this.name}_bucket${formatLabels({ le: String(b) })} ${this.counts[i]}`));
    lines.push(`${this.name}_bucket{le="+Inf"} ${this.count}`, `${this.name}_sum ${this.sum}`, `${this.name}_count ${this.count}`);
    return lines;
  }
}

/** How a POST /v1/telemetry request ended. */
export const TELEMETRY_RESULTS = ['accepted', 'duplicate', 'invalid', 'unauthorized', 'forbidden', 'rate_limited', 'error'] as const;
export type TelemetryResult = (typeof TELEMETRY_RESULTS)[number];

/** The result label for a finished telemetry response. */
export function telemetryResult(status: number, duplicate: boolean): TelemetryResult {
  if (status === 202) return duplicate ? 'duplicate' : 'accepted';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate_limited';
  if (status >= 400 && status < 500) return 'invalid';
  return 'error';
}

/** Metrics of the telemetry ingest path, one set per API instance. */
export function createIngestMetrics() {
  return {
    batches: new Counter('servitor_telemetry_batches_total', 'Telemetry batches received, by result.', {
      name: 'result',
      values: TELEMETRY_RESULTS
    }),
    samples: new Counter('servitor_telemetry_samples_total', 'Telemetry samples stored (duplicate batches add none).'),
    duration: new Histogram(
      'servitor_telemetry_ingest_duration_seconds',
      'Time from receiving a telemetry batch to answering 202, for accepted and duplicate batches.',
      [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5]
    )
  };
}
export type IngestMetrics = ReturnType<typeof createIngestMetrics>;

const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * The request id to use: the client's X-Request-Id when it is a short opaque
 * token, otherwise a new one. Anything else (long values, spaces, @, quotes)
 * is replaced, so a request id never carries an email or log-breaking text.
 */
export function requestIdFrom(header: string | undefined, generate: () => string): string {
  return header && REQUEST_ID.test(header) ? header : generate();
}
