import 'dotenv/config';
import './config.js';
import { dispatchDue, dispatchOptionsFromEnv, transportsFromEnv } from './notify.js';
import { JOB_USAGE, parseJobArgs } from './job-args.js';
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

const parsed = parseJobArgs(process.argv.slice(2));
if (!parsed) {
  console.error(JOB_USAGE);
  process.exit(2);
}
const { command, apply, tenantId } = parsed;

async function main(): Promise<unknown> {
  const dryRun = !apply;
  switch (command) {
    case 'dispatch': {
      const { transports, problems } = transportsFromEnv();
      if (problems.length) return { problems };
      return { channels: transports.map((t) => t.channel), result: await dispatchDue(pool, transports, dispatchOptionsFromEnv()) };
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
      if (!tenantId) throw new Error('purge-tenant needs --tenant'); // parseJobArgs guarantees it
      // Direct purge bypasses the request/grace-period flow: operators only,
      // and only after the documented approval (docs/data-lifecycle.md).
      const out = await withAdvisoryLock(pool, LIFECYCLE_LOCK_KEY, () => purgeTenant(pool, tenantId, { dryRun }));
      return out ?? { skipped: 'another lifecycle job holds the lock' };
    }
  }
}

try {
  console.log(JSON.stringify(await main(), null, 2));
} catch (error) {
  console.error('job_failed', error instanceof Error ? error.message : String(error));
  reportError(error, 'jobs', { command });
  await flushErrors();
  process.exitCode = 1;
} finally {
  await pool.end();
}
