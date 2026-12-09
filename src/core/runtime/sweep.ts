import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';

/**
 * Recovery queries for the startup sweep and the idle timer (SPEC §10.11, §11). Expired leases and
 * overdue retries need no query of their own: claimNext() already picks them up.
 */

/**
 * Pending approvals past their expiry become 'expired', and their runs are queued to hear about it.
 * Called by the sweep and idle timer, and on every read of approvals (SPEC §11), so expiry is right
 * even if nothing ran while the app slept.
 */
export async function expireOverdueApprovals(db: Pick<Db, 'execute'>, workspaceId?: string): Promise<number> {
  const scope = workspaceId ? sql`AND workspace_id = ${workspaceId}` : sql``;
  const res = await db.execute(sql`
    WITH expired AS (
      UPDATE approvals SET status = 'expired', decided_at = now()
       WHERE status = 'pending' AND expires_at <= now() ${scope}
       RETURNING run_id, workspace_id)
    UPDATE runs r SET status = 'queued', next_attempt_at = now()
      FROM expired e
     WHERE r.id = e.run_id AND r.workspace_id = e.workspace_id AND r.status = 'waiting_approval'
    RETURNING r.id`);
  return res.rows.length;
}

/** Deletes expired demo and eval-sandbox workspaces through the owner-owned function (D22). */
export async function cleanupExpiredWorkspaces(db: Pick<Db, 'execute'>): Promise<number> {
  const res = await db.execute<{ n: number }>(sql`SELECT cleanup_expired_workspaces() AS n`);
  return Number(res.rows[0]?.n ?? 0);
}

/**
 * The soonest moment something becomes due: a queued run's next attempt, a running run's lease expiry
 * or a pending approval's expiry. Returns milliseconds from now (database time), or null if nothing
 * is waiting. One query, run only when the worker goes idle.
 */
export async function msUntilNextEvent(db: Pick<Db, 'execute'>): Promise<number | null> {
  const res = await db.execute<{ ms: number | null }>(sql`
    SELECT extract(epoch FROM least(
             (SELECT min(next_attempt_at) FROM runs WHERE status = 'queued'),
             (SELECT min(lease_expires_at) FROM runs WHERE status = 'running'),
             (SELECT min(expires_at) FROM approvals WHERE status = 'pending')) - now()) * 1000 AS ms`);
  const ms = res.rows[0]?.ms;
  return ms == null ? null : Math.max(0, Number(ms));
}
