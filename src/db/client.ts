import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';

/**
 * Connection pool for the app's own queries (as the restricted app role).
 *
 * Kept small: the free Render instance has 512 MB, and Neon's free compute has a limited
 * number of connections. Timeouts are short so /readyz answers quickly when the DB is down.
 */
export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({
    connectionString,
    max: 5,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    query_timeout: 10_000,
  });
}

export function createDb(pool: pg.Pool) {
  return drizzle(pool);
}

export type Db = ReturnType<typeof createDb>;
