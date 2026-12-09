import pg from 'pg';
import { loadDotEnvIfPresent } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';

const silentLog = { info: () => {} };

/**
 * The test database URL, with guards so a mistake can never wipe a real database:
 * the database name must end in `_test`, and Neon hosts are refused outright (CI and local only).
 */
export function testDatabaseUrl(): string {
  loadDotEnvIfPresent();
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    throw new Error('TEST_DATABASE_URL is not set. See .env.example and the README (local Postgres setup).');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Node's URL error carries the whole input string, password included, and Vitest would print it.
    throw new Error('TEST_DATABASE_URL is not a valid URL (value not shown, it may contain a password).');
  }
  const dbName = parsed.pathname.replace(/^\//, '');
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to use "${dbName}" for tests: the database name must end in _test.`);
  }
  if (parsed.hostname.includes('neon')) {
    throw new Error('Refusing to run tests against Neon. Tests use a local or CI Postgres only.');
  }
  return url;
}

/**
 * Wipes the test database back to empty. Also makes sure an `app_user` role exists (NOLOGIN is enough:
 * tests switch to it with SET ROLE), so the grants migration has a role to grant to, like on Neon.
 */
export async function resetDatabase(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS drizzle CASCADE');
    await client.query('DROP SCHEMA IF EXISTS public CASCADE');
    await client.query('CREATE SCHEMA public');
    await client.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
          CREATE ROLE app_user NOLOGIN;
        END IF;
      END $$;`);
  } finally {
    await client.end();
  }
}

/** Wipes the test database and applies all migrations. Call once per test file (in beforeAll). */
export async function freshMigratedDatabase(): Promise<string> {
  const url = testDatabaseUrl();
  await resetDatabase(url);
  await runMigrations(url, silentLog);
  return url;
}

export { silentLog };
