import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';

/** The migrations folder sits at the repo root. This file is at src/db/ or dist/db/: two levels down. */
export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

/**
 * Arbitrary constant identifying "the migration lock" for pg_advisory_lock.
 * Any 64-bit number works, as long as nothing else in the app uses the same one.
 */
const MIGRATION_LOCK_KEY = 727_001;

type Log = { info: (msg: string) => void };

/**
 * Applies pending migrations, safely even if two instances start at once (SPEC §21.3).
 *
 * Render Free has no pre-deploy step, so this runs at app startup. During a deploy the old and the
 * new instance can overlap; a session-level advisory lock makes the second one wait until the first
 * has finished. The lock belongs to the connection (session), which is why we use one dedicated
 * client and why Neon's pooled endpoint (transaction pooling) can't be used.
 */
export async function runMigrations(connectionString: string, log: Log): Promise<void> {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
    try {
      await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_DIR });
      log.info('migrations are up to date');
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
    }
  } finally {
    await client.end();
  }
}

/** Number of migrations in the repo's journal, used by /readyz to check the DB is current. */
export function expectedMigrationCount(): number {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_DIR, 'meta', '_journal.json'), 'utf8')) as {
    entries: unknown[];
  };
  return journal.entries.length;
}
