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

  private async get<T>(path: string): Promise<T> {
    if (!this.accessToken) await this.refresh();
    let response = await this.send(path);
    if (response.status === 401) {
      // The access token expired (or the API restarted with a new key): retry once.
      await this.refresh();
      response = await this.send(path);
      if (response.status === 401) {
        this.clear();
        throw new SessionExpiredError();
      }
    }
    if (!response.ok) throw new ApiError(response.status, await errorCode(response));
    return (await response.json()) as T;
  }

  private send(path: string): Promise<Response> {
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      headers: { authorization: `Bearer ${this.accessToken ?? ''}` }
    });
  }
}
