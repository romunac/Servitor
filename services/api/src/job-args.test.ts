import test from 'node:test';
import assert from 'node:assert/strict';
import { parseJobArgs } from './job-args.js';
import { dispatchOptionsFromEnv } from './notify.js';

const TENANT = '0f8fad5b-d9cb-469f-a165-70867728950e';

test('job arguments: valid forms', () => {
  assert.deepEqual(parseJobArgs(['dispatch']), { command: 'dispatch', apply: false, tenantId: undefined });
  assert.deepEqual(parseJobArgs(['retention', '--apply']), { command: 'retention', apply: true, tenantId: undefined });
  assert.deepEqual(parseJobArgs(['retention', '--tenant', TENANT.toUpperCase(), '--apply']), {
    command: 'retention',
    apply: true,
    tenantId: TENANT
  });
  assert.deepEqual(parseJobArgs(['purge-tenant', '--apply', '--tenant', TENANT]), {
    command: 'purge-tenant',
    apply: true,
    tenantId: TENANT
  });
});

test('job arguments: a bare --tenant is refused instead of meaning every tenant', () => {
  assert.equal(parseJobArgs(['retention', '--apply', '--tenant']), null);
  assert.equal(parseJobArgs(['retention', '--tenant', '--apply']), null);
  assert.equal(parseJobArgs(['retention', '--tenant', 'not-a-uuid']), null);
});

test('job arguments: unknown commands, unknown flags and missing tenants are refused', () => {
  assert.equal(parseJobArgs([]), null);
  assert.equal(parseJobArgs(['purge']), null);
  assert.equal(parseJobArgs(['retention', '--aply']), null);
  assert.equal(parseJobArgs(['purge-tenant', '--apply']), null);
  assert.equal(parseJobArgs(['deletions', '--tenant', TENANT]), null);
  assert.equal(parseJobArgs(['retention', '--tenant', TENANT, '--tenant', TENANT]), null);
});

test('dispatch settings come from the same variables for the API and the jobs CLI', () => {
  assert.deepEqual(
    dispatchOptionsFromEnv({ APP_BASE_URL: 'https://servitor.example.invalid', NOTIFY_MAX_ATTEMPTS: '20', NOTIFY_BASE_BACKOFF_MS: '1000' }),
    { appBaseUrl: 'https://servitor.example.invalid', maxAttempts: 20, baseBackoffMs: 1000 }
  );
  assert.deepEqual(dispatchOptionsFromEnv({}), { appBaseUrl: null, maxAttempts: undefined, baseBackoffMs: undefined });
});
