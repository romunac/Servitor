// Typed client for the Servitor API, as the dashboard uses it.
//
// Session handling: the access token (15 minutes) lives only in memory. The
// refresh token is kept in sessionStorage so a page reload keeps the user
// signed in while the tab is open; closing the tab ends the session.

export type MetricName = 'temperature_c' | 'cpu_percent' | 'memory_percent';
export type HealthState = 'healthy' | 'stale' | 'offline' | 'sensor_missing';
export type Role = 'tenant_admin' | 'analyst' | 'read_only_manager';

export interface TenantMembership {
  id: string;
  name: string;
  role: Role;
}

export interface Me {
  user: { id: string; email: string };
  tenants: TenantMembership[];
}

export interface LatestMetric {
  value: number;
  observedAt: string;
}

export interface FleetHost {
  id: string;
  name: string | null;
  agentVersion: string;
  lastSeenAt: string;
  health: HealthState;
  sensors: Record<MetricName, boolean>;
  latest: Partial<Record<MetricName, LatestMetric>>;
}

export interface FleetSnapshot {
  tenantId: string;
  generatedAt: string;
  counts: Record<'total' | HealthState, number>;
  hosts: FleetHost[];
}

export interface HistoryPoint {
  start: string;
  avg: number;
  min: number;
  max: number;
  count: number;
}

export interface MetricHistory {
  hostId: string;
  metric: MetricName;
  unit: 'celsius' | 'percent';
  from: string;
  to: string;
  bucketSeconds: number;
  points: HistoryPoint[];
}

export type Severity = 'warning' | 'critical';
export type IncidentStatus = 'open' | 'in_progress' | 'resolved';

export interface Incident {
  id: string;
  tenantId: string;
  hostId: string;
  ruleKey: string;
  severity: Severity;
  status: IncidentStatus;
  policyId: string | null;
  policyVersion: number | null;
  metric: MetricName | null;
  currentValue: number | null;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  assignedTo: string | null;
  openedAt: string;
  resolvedAt: string | null;
}

export interface IncidentNote {
  id: string;
  authorId: string | null;
  body: string;
  createdAt: string;
}

export type IncidentEventType =
  | 'opened'
  | 'acknowledged'
  | 'assigned'
  | 'severity_changed'
  | 'note_added'
  | 'resolved'
  | 'recovered';

export interface IncidentEvent {
  id: string;
  actorId: string | null;
  eventType: IncidentEventType;
  fromValue: string | null;
  toValue: string | null;
  createdAt: string;
}

export interface IncidentDetail {
  incident: Incident;
  notes: IncidentNote[];
  events: IncidentEvent[];
}

export interface Member {
  id: string;
  email: string;
  role: Role;
}

export interface AlertPolicyInput {
  name: string;
  metric: MetricName;
  warningThreshold: number;
  criticalThreshold: number;
  sustainedSeconds: number;
  hysteresis: number;
  enabled: boolean;
}

export interface AlertPolicy extends AlertPolicyInput {
  id: string;
  tenantId: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

interface TokenResponse {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(`API request failed: ${status} ${code}`);
    this.name = 'ApiError';
  }
}

/** The session is gone (refresh token missing, expired or revoked): sign in again. */
export class SessionExpiredError extends Error {
  constructor() {
    super('session expired');
    this.name = 'SessionExpiredError';
  }
}

const REFRESH_TOKEN_KEY = 'servitor.refreshToken';

type HttpMethod = 'GET' | 'POST' | 'PATCH';

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

async function errorCode(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === 'string' ? body.error : 'unknown_error';
  } catch {
    return 'unknown_error';
  }
}

export class ApiClient {
  private accessToken: string | null = null;
  private refreshing: Promise<void> | null = null;
  private readonly fetchImpl: FetchLike;
  private readonly storage: StorageLike;
  private readonly baseUrl: string;

  constructor(options: { fetch?: FetchLike; storage?: StorageLike; baseUrl?: string } = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.storage = options.storage ?? window.sessionStorage;
    this.baseUrl = options.baseUrl ?? '';
  }

  /** True when a refresh token is stored, so the user may still be signed in. */
  hasSession(): boolean {
    return this.storage.getItem(REFRESH_TOKEN_KEY) !== null;
  }

  async login(email: string, password: string): Promise<void> {
    const response = await this.fetchImpl(`${this.baseUrl}/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    if (!response.ok) throw new ApiError(response.status, await errorCode(response));
    this.store((await response.json()) as TokenResponse);
  }

  /** Revoke the refresh token on the server (best effort) and forget the session locally. */
  async logout(): Promise<void> {
    const refreshToken = this.storage.getItem(REFRESH_TOKEN_KEY);
    this.clear();
    if (!refreshToken) return;
    try {
      await this.fetchImpl(`${this.baseUrl}/v1/auth/logout`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken })
      });
    } catch {
      // The local session is already gone; an unreachable API must not keep the user signed in.
    }
  }

  me(): Promise<Me> {
    return this.get<Me>('/v1/me');
  }

  fleet(tenantId: string): Promise<FleetSnapshot> {
    return this.get<FleetSnapshot>(`/v1/tenants/${encodeURIComponent(tenantId)}/fleet`);
  }

  incidents(tenantId: string): Promise<{ incidents: Incident[] }> {
    return this.get(`${tenantPath(tenantId)}/incidents`);
  }

  incident(tenantId: string, incidentId: string): Promise<IncidentDetail> {
    return this.get(`${tenantPath(tenantId)}/incidents/${encodeURIComponent(incidentId)}`);
  }

  members(tenantId: string): Promise<{ members: Member[] }> {
    return this.get(`${tenantPath(tenantId)}/members`);
  }

  policies(tenantId: string): Promise<{ policies: AlertPolicy[] }> {
    return this.get(`${tenantPath(tenantId)}/policies`);
  }

  createPolicy(tenantId: string, input: AlertPolicyInput): Promise<unknown> {
    return this.request('POST', `${tenantPath(tenantId)}/policies`, input);
  }

  /** Sends every field, so the result does not depend on how the API merges a partial update. */
  updatePolicy(tenantId: string, policyId: string, input: AlertPolicyInput): Promise<unknown> {
    return this.request('PATCH', `${tenantPath(tenantId)}/policies/${encodeURIComponent(policyId)}`, input);
  }

  acknowledgeIncident(tenantId: string, incidentId: string): Promise<unknown> {
    return this.post(`${incidentPath(tenantId, incidentId)}/acknowledge`, {});
  }

  assignIncident(tenantId: string, incidentId: string, userId: string): Promise<unknown> {
    return this.post(`${incidentPath(tenantId, incidentId)}/assign`, { userId });
  }

  addIncidentNote(tenantId: string, incidentId: string, body: string): Promise<unknown> {
    return this.post(`${incidentPath(tenantId, incidentId)}/notes`, { body });
  }

  setIncidentSeverity(tenantId: string, incidentId: string, severity: Severity): Promise<unknown> {
    return this.post(`${incidentPath(tenantId, incidentId)}/severity`, { severity });
  }

  resolveIncident(tenantId: string, incidentId: string): Promise<unknown> {
    return this.post(`${incidentPath(tenantId, incidentId)}/resolve`, {});
  }

  /**
   * Follow the fleet's server-sent event stream, calling `onSnapshot` for each
   * snapshot (one on connect, then one every 5 s). Resolves with the reason
   * the server ended the stream ('token_expired', 'forbidden'), or 'closed'
   * when the connection ended without one. EventSource cannot send a bearer
   * token, so this reads the stream with fetch.
   */
  async streamFleet(
    tenantId: string,
    onSnapshot: (snapshot: FleetSnapshot) => void,
    signal: AbortSignal
  ): Promise<string> {
    const path = `${tenantPath(tenantId)}/fleet/stream`;
    if (!this.accessToken) await this.refresh();
    let response = await this.openStream(path, signal);
    if (response.status === 401) {
      await this.refresh();
      response = await this.openStream(path, signal);
      if (response.status === 401) {
        this.clear();
        throw new SessionExpiredError();
      }
    }
    if (!response.ok) throw new ApiError(response.status, await errorCode(response));
    if (!response.body) return 'closed';

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return 'closed';
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSse(buffer);
        buffer = parsed.rest;
        for (const event of parsed.events) {
          if (event.event === 'end') return endReason(event.data);
          if (event.event === 'message' && event.data) onSnapshot(JSON.parse(event.data) as FleetSnapshot);
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  history(tenantId: string, hostId: string, metric: MetricName, from: Date, to: Date): Promise<MetricHistory> {
    const query = new URLSearchParams({ metric, from: from.toISOString(), to: to.toISOString() });
    return this.get<MetricHistory>(
      `/v1/tenants/${encodeURIComponent(tenantId)}/hosts/${encodeURIComponent(hostId)}/history?${query.toString()}`
    );
  }

  private store(tokens: TokenResponse): void {
    this.accessToken = tokens.accessToken;
    this.storage.setItem(REFRESH_TOKEN_KEY, tokens.refreshToken);
  }

  private clear(): void {
    this.accessToken = null;
    this.storage.removeItem(REFRESH_TOKEN_KEY);
  }

  /** Exchange the stored refresh token for new tokens; concurrent callers share one exchange. */
  private refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      const refreshToken = this.storage.getItem(REFRESH_TOKEN_KEY);
      if (!refreshToken) throw new SessionExpiredError();
      const response = await this.fetchImpl(`${this.baseUrl}/v1/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refreshToken })
      });
      if (response.status === 401) {
        this.clear();
        throw new SessionExpiredError();
      }
      if (!response.ok) throw new ApiError(response.status, await errorCode(response));
      this.store((await response.json()) as TokenResponse);
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  private post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('POST', path, body);
  }

  private async request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
    if (!this.accessToken) await this.refresh();
    let response = await this.send(method, path, body);
    if (response.status === 401) {
      // The access token expired (or the API restarted with a new key): retry once.
      await this.refresh();
      response = await this.send(method, path, body);
      if (response.status === 401) {
        this.clear();
        throw new SessionExpiredError();
      }
    }
    if (!response.ok) throw new ApiError(response.status, await errorCode(response));
    return (await response.json()) as T;
  }

  private openStream(path: string, signal: AbortSignal): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      headers: { authorization: `Bearer ${this.accessToken ?? ''}`, accept: 'text/event-stream' },
      signal
    });
  }

  private send(method: HttpMethod, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.accessToken ?? ''}` };
    if (body !== undefined) headers['content-type'] = 'application/json';
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  }
}

function tenantPath(tenantId: string): string {
  return `/v1/tenants/${encodeURIComponent(tenantId)}`;
}

function incidentPath(tenantId: string, incidentId: string): string {
  return `${tenantPath(tenantId)}/incidents/${encodeURIComponent(incidentId)}`;
}

export interface SseEvent {
  event: string;
  data: string;
}

/**
 * Split complete server-sent events off the front of `buffer`. Returns the
 * events and the unfinished remainder to keep for the next chunk. Handles
 * LF and CRLF line ends, multi-line data and comment lines.
 */
export function parseSse(buffer: string): { events: SseEvent[]; rest: string } {
  // A chunk may end between the CR and LF of one line break: keep that CR.
  const heldCr = buffer.endsWith('\r');
  const normalized = (heldCr ? buffer.slice(0, -1) : buffer).replace(/\r\n?/g, '\n');
  const blocks = normalized.split('\n\n');
  const rest = (blocks.pop() ?? '') + (heldCr ? '\r' : '');
  const events: SseEvent[] = [];
  for (const block of blocks) {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    if (data.length || event !== 'message') events.push({ event, data: data.join('\n') });
  }
  return { events, rest };
}

function endReason(data: string): string {
  try {
    const parsed = JSON.parse(data) as { reason?: unknown };
    return typeof parsed.reason === 'string' ? parsed.reason : 'closed';
  } catch {
    return 'closed';
  }
}
