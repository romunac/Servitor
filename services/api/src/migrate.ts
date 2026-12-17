import 'dotenv/config';
import './config.js';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { pool } from './store.js';
import { flushErrors, reportError } from './observability.js';

const migrations = ['001_initial.sql', '002_identity.sql', '003_dashboard.sql', '004_delivery_lifecycle.sql', '005_hot_path_indexes.sql'];

try {
  for (const name of migrations) {
    const path = fileURLToPath(new URL(`./migrations/${name}`, import.meta.url));
    const sql = await readFile(path, 'utf8');
    await pool.query(sql);
    console.log(`Migration applied: ${name}`);
  }
} catch (error) {
  console.error('migration_failed', error);
  reportError(error, 'migrate');
  await flushErrors();
  process.exitCode = 1;
} finally {
  await pool.end();
}
