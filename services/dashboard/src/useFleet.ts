import { useCallback, useEffect, useState } from 'react';
import type { ApiClient, FleetSnapshot } from './api';

// Fleet snapshots are polled. The API's SSE stream (5 s) is the next step;
// polling keeps the first version simple and works through any proxy.
export const FLEET_POLL_MS = 30_000;

export interface FleetState {
  snapshot: FleetSnapshot | null;
  error: unknown;
  loading: boolean;
  reload: () => void;
}

export function useFleet(api: ApiClient, tenantId: string, pollMs = FLEET_POLL_MS): FleetState {
  const [snapshot, setSnapshot] = useState<FleetSnapshot | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const reload = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    setSnapshot(null);
    setLoading(true);
  }, [tenantId]);

  useEffect(() => {
    let cancelled = false;
    api
      .fleet(tenantId)
      .then((next) => {
        if (cancelled) return;
        setSnapshot(next);
        setError(null);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(caught);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    const timer = setTimeout(reload, pollMs);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [api, tenantId, tick, pollMs, reload]);

  return { snapshot, error, loading, reload };
}
