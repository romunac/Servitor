import { useCallback, useEffect, useState } from 'react';
import { ApiError, SessionExpiredError, type ApiClient, type FleetSnapshot } from './api';

export type LiveMode = 'connecting' | 'live' | 'reconnecting';

export interface LiveHandlers {
  onSnapshot: (snapshot: FleetSnapshot) => void;
  onMode: (mode: LiveMode) => void;
  /** A failure the user should see; the loop has stopped when `final` is true. */
  onError: (error: unknown, final: boolean) => void;
}

/** Waits after the 1st, 2nd, ... failed connection; the last one repeats. */
export const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 30_000];

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true }
    );
  });
}

/** Errors after which reconnecting cannot help. */
function isFinal(error: unknown): boolean {
  return error instanceof SessionExpiredError || (error instanceof ApiError && error.status === 403);
}

/**
 * Keep the fleet live from the API's SSE stream until `signal` aborts.
 *
 * - The stream ends when the access token expires; reconnect at once (the
 *   client refreshes the token on the 401).
 * - When the stream cannot be opened or drops (network, API restart, the
 *   per-user stream limit), fetch one snapshot so the page stays current,
 *   then retry with growing delays. A snapshot from the stream resets them.
 * - Stop on an expired session or a 403: retrying would not help.
 */
export async function runLiveFleet(
  api: ApiClient,
  tenantId: string,
  handlers: LiveHandlers,
  signal: AbortSignal,
  delays: number[] = RETRY_DELAYS_MS
): Promise<void> {
  let failures = 0;
  handlers.onMode('connecting');
  while (!signal.aborted) {
    let reason: string;
    try {
      reason = await api.streamFleet(
        tenantId,
        (snapshot) => {
          failures = 0;
          handlers.onSnapshot(snapshot);
          handlers.onMode('live');
        },
        signal
      );
    } catch (error) {
      if (signal.aborted) return;
      if (isFinal(error)) {
        handlers.onError(error, true);
        return;
      }
      reason = 'failed';
    }
    if (signal.aborted) return;
    if (reason === 'forbidden') {
      handlers.onError(new ApiError(403, 'forbidden'), true);
      return;
    }
    if (reason === 'token_expired') continue;

    handlers.onMode('reconnecting');
    try {
      handlers.onSnapshot(await api.fleet(tenantId));
    } catch (error) {
      if (signal.aborted) return;
      handlers.onError(error, isFinal(error));
      if (isFinal(error)) return;
    }
    const delay = delays[Math.min(failures, delays.length - 1)] ?? 30_000;
    failures += 1;
    await sleep(delay, signal);
  }
}

export interface LiveFleet {
  data: FleetSnapshot | null;
  error: unknown;
  mode: LiveMode;
  /** Start over, after the loop stopped on an error. */
  restart: () => void;
}

export function useLiveFleet(api: ApiClient, tenantId: string, delays: number[] = RETRY_DELAYS_MS): LiveFleet {
  const [data, setData] = useState<FleetSnapshot | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [mode, setMode] = useState<LiveMode>('connecting');
  const [run, setRun] = useState(0);
  const restart = useCallback(() => setRun((n) => n + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    void runLiveFleet(
      api,
      tenantId,
      {
        onSnapshot: (snapshot) => {
          setData(snapshot);
          setError(null);
        },
        onMode: setMode,
        onError: (caught) => setError(caught)
      },
      controller.signal,
      delays
    );
    return () => controller.abort();
  }, [api, tenantId, delays, run]);

  return { data, error, mode, restart };
}
