import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { expectedMigrationCount, runMigrations } from '../../src/db/migrate.js';
import { resetDatabase, silentLog, testDatabaseUrl } from '../helpers/db.js';

async function appliedMigrations(url: string): Promise<number> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations');
    return rows[0].n as number;
  } finally {
    await client.end();
  }
}

describe('T-INFRA-02 migrations are safe when two instances start at once', () => {
  it('two concurrent runners both finish and each migration is applied exactly once', async () => {
    const url = testDatabaseUrl();
    await resetDatabase(url);

    // Like two Render instances overlapping during a deploy.
    await Promise.all([runMigrations(url, silentLog), runMigrations(url, silentLog)]);

    expect(await appliedMigrations(url)).toBe(expectedMigrationCount());
  });

  it('running again later is a no-op', async () => {
    const url = testDatabaseUrl();
    await runMigrations(url, silentLog);
    expect(await appliedMigrations(url)).toBe(expectedMigrationCount());
  });

  it('releases the lock, so a later runner never waits forever', async () => {
    const url = testDatabaseUrl();
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      const { rows } = await client.query('SELECT pg_try_advisory_lock(727001) AS got');
      expect(rows[0].got).toBe(true);
      await client.query('SELECT pg_advisory_unlock(727001)');
    } finally {
      await client.end();
    }
  });
});
