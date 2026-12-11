import type { ErrorEvent } from '@sentry/node';

// Pure Sentry settings, kept free of SDK side effects so they can be tested
// without initializing Sentry. See docs/error-tracking.md.

/** Request headers that can carry credentials or client addresses. */
const HIDDEN_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'x-forwarded-for', 'x-real-ip', 'forwarded']);

/** Health, readiness and metrics probes, and the long-lived fleet stream. */
const NEVER_TRACED = /\/(health|ready|metrics)(\?|$)|\/fleet\/stream(\?|$)/;

/** Every agent posts telemetry every few seconds: trace only a small share. */
export const TELEMETRY_TRACE_RATE = 0.01;
export const DEFAULT_TRACE_RATE = 0.2;

/**
 * Last line of defence before an error event leaves the process: request
 * bodies (passwords, enrollment tokens, telemetry), cookies, query strings,
 * credential and client-address headers, and user data are removed even if
 * an SDK default changes.
 */
export function scrubEvent(event: ErrorEvent): ErrorEvent {
  const request = event.request;
  if (request) {
    delete request.data;
    delete request.cookies;
    delete request.query_string;
    if (request.headers) {
      for (const name of Object.keys(request.headers)) {
        if (HIDDEN_HEADERS.has(name.toLowerCase())) delete request.headers[name];
      }
    }
  }
  delete event.user;
  return event;
}

/** Share of traces kept for a span name or request URL. */
export function traceSampleRate(target: string): number {
  if (NEVER_TRACED.test(target)) return 0;
  if (target.includes('/v1/telemetry')) return TELEMETRY_TRACE_RATE;
  return DEFAULT_TRACE_RATE;
}
