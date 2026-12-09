import { sql } from 'drizzle-orm';
import type { Db } from '../client.js';

/**
 * Fixed-window rate limit kept in Postgres (SPEC §17), so it is correct across instances and restarts
 * without Redis. One atomic upsert counts the hit; the window comes from database time, not the worker's
 * clock (CLAUDE.md invariant 10). Returns whether this hit is within the limit.
 */
export async function hitRateLimit(
  db: Pick<Db, 'execute'>,
  bucket: string,
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<boolean> {
  const result = await db.execute<{ count: number }>(sql`
    INSERT INTO rate_limits (bucket, key, window_start, count)
    VALUES (${bucket}, ${key},
            date_bin(make_interval(secs => ${windowSeconds}), now(), timestamptz '2000-01-01'), 1)
    ON CONFLICT (bucket, key, window_start) DO UPDATE SET count = rate_limits.count + 1
    RETURNING count`);
  const count = Number(result.rows[0]?.count ?? 0);
  return count <= limit;
}
