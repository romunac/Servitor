import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

// The one list of database migrations: every NNN_name.sql file in
// ./migrations, in order of its number. Adding a migration means adding a
// file; nothing else lists them. The build copies the folder to dist/.

const MIGRATION_NAME = /^\d{3}_[a-z0-9_]+\.sql$/;
const migrationsDir = new URL('./migrations/', import.meta.url);

/** Migration file names in the order they are applied. */
export async function migrationFiles(): Promise<string[]> {
  const names = (await readdir(migrationsDir)).filter((name) => name.endsWith('.sql'));
  const misnamed = names.filter((name) => !MIGRATION_NAME.test(name));
  if (misnamed.length > 0) {
    throw new Error(`migration files must be named NNN_name.sql: ${misnamed.join(', ')}`);
  }
  return names.sort();
}

/**
 * Applies every migration in order. Each file is idempotent, so running
 * them again on an up-to-date database changes nothing.
 */
export async function applyMigrations(
  db: Pick<pg.Pool, 'query'>,
  onApplied: (name: string) => void = () => undefined
): Promise<string[]> {
  const names = await migrationFiles();
  for (const name of names) {
    await db.query(await readFile(fileURLToPath(new URL(name, migrationsDir)), 'utf8'));
    onApplied(name);
  }
  return names;
}
