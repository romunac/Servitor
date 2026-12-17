import 'dotenv/config';
import './config.js';
import { pool } from './store.js';
import { flushErrors, reportError } from './observability.js';
import { applyMigrations } from './schema.js';

try {
  await applyMigrations(pool, (name) => console.log(`Migration applied: ${name}`));
} catch (error) {
  console.error('migration_failed', error);
  reportError(error, 'migrate');
  await flushErrors();
  process.exitCode = 1;
} finally {
  await pool.end();
}
