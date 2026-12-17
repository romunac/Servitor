import * as Sentry from '@sentry/node';

/** Which part of the API an error came from, as a Sentry tag. */
export type Component =
  | 'ingest'
  | 'evaluate'
  | 'notify'
  | 'lifecycle'
  | 'jobs'
  | 'migrate'
  | 'startup'
  | 'database'
  | 'redis';

/**
 * Reports an error that the code catches and handles itself, so it never
 * reaches the Express error handler. Tags hold opaque IDs only: never host
 * names, emails, addresses or metric values. Does nothing when Sentry is off.
 */
export function reportError(error: unknown, component: Component, ids: Record<string, string> = {}): void {
  Sentry.captureException(error, { tags: { component, ...ids } });
}

/** Sends queued events before a one-shot command or a failed start exits. */
export async function flushErrors(timeoutMs = 2000): Promise<void> {
  await Sentry.flush(timeoutMs);
}

export { withMonitor } from '@sentry/node';
