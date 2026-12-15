import { useCallback, useEffect, useState } from 'react';
import type { ApiClient, FleetSnapshot, Incident, Member } from './api';

// Fleet snapshots and incidents are polled. The API's SSE stream (5 s) is the
// next step; polling keeps this version simple and works through any proxy.
export const FLEET_POLL_MS = 30_000;

export interface Polled<T> {
  data: T | null;
  error: unknown;
  reload: () => void;
}

/** Load `load()` now and every `pollMs` (0: once); `reload` loads again at once. */
export function usePolled<T>(load: () => Promise<T>, pollMs: number): Polled<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    let cancelled = false;
    load()
      .then((next) => {
        if (cancelled) return;
        setData(next);
        setError(null);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(caught);
      });
    const timer = pollMs > 0 ? setTimeout(reload, pollMs) : undefined;
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [load, tick, pollMs, reload]);

  return { data, error, reload };
}

export function useFleet(api: ApiClient, tenantId: string, pollMs = FLEET_POLL_MS): Polled<FleetSnapshot> {
  const load = useCallback(() => api.fleet(tenantId), [api, tenantId]);
  return usePolled(load, pollMs);
}

export function useIncidents(api: ApiClient, tenantId: string, pollMs = FLEET_POLL_MS): Polled<Incident[]> {
  const load = useCallback(() => api.incidents(tenantId).then((r) => r.incidents), [api, tenantId]);
  return usePolled(load, pollMs);
}

export function useMembers(api: ApiClient, tenantId: string): Polled<Member[]> {
  const load = useCallback(() => api.members(tenantId).then((r) => r.members), [api, tenantId]);
  return usePolled(load, 0);
}
