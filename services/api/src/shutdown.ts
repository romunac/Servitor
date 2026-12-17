import type { Server } from 'node:http';

// Graceful stop on SIGTERM (docker stop, a rolling deploy) and SIGINT.
// Without it Node exits at once: requests in flight are cut off, an alert
// email can be half sent, and open dashboard streams see a reset instead of
// an "end" event telling them to reconnect.

/** Docker waits 10 s after SIGTERM before SIGKILL; finish well before. */
export const SHUTDOWN_TIMEOUT_MS = 8000;

export interface ShutdownSteps {
  server: Server;
  /** Ends live streams and waits for background work started by requests. */
  drainApp: () => Promise<void>;
  /** Waits for the notification dispatcher to finish its current batch. */
  drainDispatcher: () => Promise<void>;
  /** Closes Redis and the database pool, once nothing uses them. */
  closeConnections: () => Promise<void>;
  /** Sends queued error reports. */
  flush: () => Promise<void>;
  log?: (event: string, details?: Record<string, unknown>) => void;
}

function within(ms: number, work: Promise<unknown>): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref();
    work.then(
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      () => {
        clearTimeout(timer);
        resolve(false);
      }
    );
  });
}

/**
 * Stops taking requests, lets the ones in flight finish, ends streams and
 * background work, then closes connections. Resolves true when everything
 * finished in time; on timeout the remaining connections are dropped and it
 * resolves false. It never rejects.
 */
export async function shutdown(steps: ShutdownSteps, timeoutMs = SHUTDOWN_TIMEOUT_MS): Promise<boolean> {
  const log = steps.log ?? ((event, details) => console.log(event, JSON.stringify(details ?? {})));
  const started = Date.now();
  const remaining = () => Math.max(0, timeoutMs - (Date.now() - started));
  log('shutdown_started', { timeoutMs });

  const serverClosed = new Promise<void>((resolve) => steps.server.close(() => resolve()));
  // close() waits for every open connection, and a keep-alive connection
  // whose request has just finished stays open, so close idle ones as they
  // appear rather than only those idle right now.
  steps.server.closeIdleConnections();
  const idleSweep = setInterval(() => steps.server.closeIdleConnections(), 100);
  idleSweep.unref();
  void serverClosed.then(() => clearInterval(idleSweep));
  const drained = await within(
    remaining(),
    Promise.all([serverClosed, steps.drainApp(), steps.drainDispatcher()])
  );
  if (!drained) {
    log('shutdown_timeout', { phase: 'drain' });
    clearInterval(idleSweep);
    steps.server.closeAllConnections();
  }
  const closed = await within(remaining(), steps.closeConnections());
  if (!closed) log('shutdown_timeout', { phase: 'connections' });
  await within(Math.max(remaining(), 500), steps.flush());
  log('shutdown_finished', { clean: drained && closed, ms: Date.now() - started });
  return drained && closed;
}

/**
 * Runs `stop` on the first SIGTERM or SIGINT and exits with 0 when it was
 * clean, 1 otherwise. A second signal exits at once.
 */
export function onShutdownSignal(
  stop: () => Promise<boolean>,
  exit: (code: number) => void = (code) => process.exit(code),
  signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT']
): void {
  let stopping = false;
  const handler = (): void => {
    if (stopping) {
      exit(1);
      return;
    }
    stopping = true;
    void stop().then(
      (clean) => exit(clean ? 0 : 1),
      () => exit(1)
    );
  };
  for (const signal of signals) process.on(signal, handler);
}
