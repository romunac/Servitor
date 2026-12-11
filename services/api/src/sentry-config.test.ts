import test from 'node:test';
import assert from 'node:assert/strict';
import type { ErrorEvent } from '@sentry/node';
import { DEFAULT_TRACE_RATE, TELEMETRY_TRACE_RATE, scrubEvent, traceSampleRate } from './sentry-config.js';

function errorEvent(fields: Partial<ErrorEvent>): ErrorEvent {
  return { type: undefined, ...fields };
}

test('scrubEvent removes bodies, cookies, query strings, credentials and user data', () => {
  const event = scrubEvent(
    errorEvent({
      request: {
        url: 'https://api.example.invalid/v1/auth/login',
        method: 'POST',
        data: { email: 'someone@example.invalid', password: 'hunter2' },
        cookies: { session: 'abc' },
        query_string: 'token=abc',
        headers: {
          Authorization: 'Bearer agent-credential',
          cookie: 'session=abc',
          'X-Forwarded-For': '203.0.113.7',
          'x-real-ip': '203.0.113.7',
          forwarded: 'for=203.0.113.7',
          'user-agent': 'servitor-agent/0.2.0',
          'content-type': 'application/json'
        }
      },
      user: { id: 'u1', email: 'someone@example.invalid', ip_address: '203.0.113.7' }
    })
  );
  assert.equal(event.request?.data, undefined);
  assert.equal(event.request?.cookies, undefined);
  assert.equal(event.request?.query_string, undefined);
  assert.deepEqual(event.request?.headers, { 'user-agent': 'servitor-agent/0.2.0', 'content-type': 'application/json' });
  assert.equal(event.user, undefined);
  assert.equal(event.request?.url, 'https://api.example.invalid/v1/auth/login');
});

test('scrubEvent keeps events without request data intact', () => {
  const event = scrubEvent(errorEvent({ message: 'job failed', tags: { component: 'jobs' } }));
  assert.equal(event.message, 'job failed');
  assert.deepEqual(event.tags, { component: 'jobs' });
});

test('probes and the fleet stream are never traced', () => {
  for (const target of [
    'GET /health',
    'GET /ready',
    'https://api.example.invalid/metrics',
    'GET /v1/tenants/0b6f/fleet/stream',
    'https://api.example.invalid/v1/tenants/0b6f/fleet/stream?token=x'
  ]) {
    assert.equal(traceSampleRate(target), 0, target);
  }
});

test('telemetry is sampled lightly and other routes at the default rate', () => {
  assert.equal(traceSampleRate('POST /v1/telemetry'), TELEMETRY_TRACE_RATE);
  assert.equal(traceSampleRate('GET /v1/tenants/0b6f/fleet'), DEFAULT_TRACE_RATE);
  assert.equal(traceSampleRate('GET /v1/tenants/0b6f/fleet/export'), DEFAULT_TRACE_RATE);
  assert.equal(traceSampleRate('GET /v1/tenants/0b6f/healthcheck-policies'), DEFAULT_TRACE_RATE);
});
