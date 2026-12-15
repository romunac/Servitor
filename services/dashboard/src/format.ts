import type { HealthState, IncidentStatus, MetricName, Severity } from './api';

export const METRICS: Record<MetricName, { label: string; unit: string; digits: number }> = {
  temperature_c: { label: 'Temperature', unit: '°C', digits: 1 },
  cpu_percent: { label: 'CPU', unit: '%', digits: 0 },
  memory_percent: { label: 'Memory', unit: '%', digits: 0 }
};

export const METRIC_ORDER: MetricName[] = ['temperature_c', 'cpu_percent', 'memory_percent'];

export const HEALTH: Record<HealthState, { label: string; description: string; dot: string; text: string }> = {
  healthy: { label: 'Healthy', description: 'Reporting normally', dot: 'bg-accent', text: 'text-accent' },
  stale: { label: 'Stale', description: 'Online, but no recent samples', dot: 'bg-warn', text: 'text-warn' },
  offline: { label: 'Offline', description: 'No heartbeat for 30 minutes', dot: 'bg-danger', text: 'text-danger' },
  sensor_missing: {
    label: 'No temperature sensor',
    description: 'Reports CPU and memory, but no temperature',
    dot: 'bg-mint',
    text: 'text-mint'
  }
};

export const HEALTH_ORDER: HealthState[] = ['offline', 'stale', 'sensor_missing', 'healthy'];

export function formatValue(metric: MetricName, value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '—';
  const { unit, digits } = METRICS[metric];
  return `${value.toFixed(digits)}${unit}`;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** "just now", "12 min ago", "3 h ago", "2 d ago". */
export function formatAgo(iso: string, now: Date): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return 'unknown';
  const elapsed = Math.max(0, now.getTime() - at);
  if (elapsed < MINUTE) return 'just now';
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min ago`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} h ago`;
  return `${Math.floor(elapsed / DAY)} d ago`;
}

export function hostLabel(host: { id: string; name: string | null }): string {
  return host.name?.trim() || host.id.slice(0, 8);
}

export interface TimeRange {
  id: '24h' | '7d' | '30d';
  label: string;
  ms: number;
}

export const RANGES: TimeRange[] = [
  { id: '24h', label: '24 hours', ms: DAY },
  { id: '7d', label: '7 days', ms: 7 * DAY },
  { id: '30d', label: '30 days', ms: 30 * DAY }
];

export const SEVERITY: Record<Severity, { label: string; text: string; border: string }> = {
  critical: { label: 'Critical', text: 'text-danger', border: 'border-danger/50' },
  warning: { label: 'Warning', text: 'text-warn', border: 'border-warn/50' }
};

export const INCIDENT_STATUS: Record<IncidentStatus, string> = {
  open: 'Open',
  in_progress: 'In progress',
  resolved: 'Resolved'
};

export function formatDateTime(iso: string): string {
  const at = new Date(iso);
  return Number.isFinite(at.getTime())
    ? at.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
    : 'unknown';
}

/** Who a user id is, as people in the tenant know them. */
export function personLabel(userId: string | null, members: ReadonlyMap<string, string>, meId: string): string {
  if (!userId) return 'Servitor';
  if (userId === meId) return 'you';
  return members.get(userId) ?? `user ${userId.slice(0, 8)}`;
}
