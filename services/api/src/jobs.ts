import 'dotenv/config';
import './config.js';
import { dispatchDue, transportsFromEnv } from './notify.js';
import {
  LIFECYCLE_LOCK_KEY,
  purgeTenant,
  retentionDefaultsFromEnv,
  runDueTenantDeletions,
  runRetention,
  runRetentionForAllTenants,
  withAdvisoryLock
} from './lifecycle.js';
import { pool } from './store.js';
import { flushErrors, reportError } from './observability.js';

// Operator entry point for the background jobs. Every lifecycle command is
// a dry run unless --apply is given. Output is one JSON document (counts
// only; no customer content).
//
//   npm run jobs -- dispatch
//   npm run jobs -- retention [--tenant <uuid>] [--apply]
//   npm run jobs -- deletions [--apply]
//   npm run jobs -- purge-tenant --tenant <uuid> [--apply]

const args = process.argv.slice(2);
const command = args[0];
const apply = args.includes('--apply');
const tenantIndex = args.indexOf('--tenant');
const tenantId = tenantIndex >= 0 ? args[tenantIndex + 1] : undefined;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function usage(): never {
  console.error('usage: jobs dispatch | retention [--tenant <uuid>] [--apply] | deletions [--apply] | purge-tenant --tenant <uuid> [--apply]');
  process.exit(2);
}

async function main(): Promise<unknown> {
  if (tenantId !== undefined && !UUID.test(tenantId)) usage();
  const dryRun = !apply;
  switch (command) {
    case 'dispatch': {
      const { transports, problems } = transportsFromEnv();
      if (problems.length) return { problems };
      return { channels: transports.map((t) => t.channel), result: await dispatchDue(pool, transports, { appBaseUrl: process.env.APP_BASE_URL || null }) };
    }
    case 'retention': {
      const defaults = retentionDefaultsFromEnv();
      const run = (): Promise<unknown> => (tenantId ? runRetention(pool, tenantId, defaults, { dryRun }) : runRetentionForAllTenants(pool, defaults, { dryRun }));
      const out = await withAdvisoryLock(pool, LIFECYCLE_LOCK_KEY, run);
      return out ?? { skipped: 'another lifecycle job holds the lock' };
    }
    case 'deletions': {
      const out = await withAdvisoryLock(pool, LIFECYCLE_LOCK_KEY, () => runDueTenantDeletions(pool, { dryRun }));
      return out ?? { skipped: 'another lifecycle job holds the lock' };
    }
    case 'purge-tenant': {
      if (!tenantId) usage();
      // Direct purge bypasses the request/grace-period flow: operators only,
      // and only after the documented approval (docs/data-lifecycle.md).
      const out = await withAdvisoryLock(pool, LIFECYCLE_LOCK_KEY, () => purgeTenant(pool, tenantId, { dryRun }));
      return out ?? { skipped: 'another lifecycle job holds the lock' };
    }
    default:
      usage();
  }
}

try {
  console.log(JSON.stringify(await main(), null, 2));
} catch (error) {
  console.error('job_failed', error instanceof Error ? error.message : String(error));
  reportError(error, 'jobs', { command: command ?? 'none' });
  await flushErrors();
  process.exitCode = 1;
} finally {
  await pool.end();
}
