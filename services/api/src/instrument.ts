// Loaded before the app with `node --import ./dist/instrument.js`, because ESM
// evaluates every import before the entry file runs. Sentry stays off unless
// SENTRY_DSN (or SENTRY_DSN_FILE) is set, so tests, CI and local runs send
// nothing. See docs/error-tracking.md.
import 'dotenv/config';
import './config.js';
import * as Sentry from '@sentry/node';
import { scrubEvent, traceSampleRate } from './sentry-config.js';

const dsn = process.env.SENTRY_DSN?.trim();

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || 'development',
    release: process.env.SENTRY_RELEASE || undefined,
    // A fixed name keeps container and machine hostnames out of events.
    serverName: 'servitor-api',
    // Local variables can hold tokens and customer data.
    includeLocalVariables: false,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: { allow: ['user-agent', 'content-type', 'content-length'] }, response: false },
      httpBodies: [],
      urlQueryParams: false
    },
    integrations: [Sentry.consoleLoggingIntegration({ levels: ['warn', 'error'] })],
    tracesSampler: ({ name, normalizedRequest }) => traceSampleRate(normalizedRequest?.url ?? name),
    beforeSend: scrubEvent
  });
}
