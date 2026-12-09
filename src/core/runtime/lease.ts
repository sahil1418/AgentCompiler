import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { AppError } from '../errors.js';
import { PLATFORM_LIMITS } from '../policy/platform.js';
import type { Tx } from '../tools/types.js';

/** Leases, claiming and fencing (SPEC §10.5). All times are database time (invariant 10). */
export const LEASE_SECONDS = 30;
export const HEARTBEAT_MS = 10_000;

export type Lease = { runId: string; workspaceId: string; leaseToken: number };

/** Thrown when this worker no longer holds the run's lease. The transaction it was in rolls back. */
export class LeaseLostError extends AppError {
  constructor(runId: string) {
    super('LEASE_LOST', `This worker no longer holds the lease on run ${runId}.`, 409);
  }
}

/**
 * Claims one runnable run: queued and due, or running with an expired lease (crashed or slept worker).
 * Only a reclaim after an expired lease increases reclaim_count (A2), never a normal re-queue, so
 * retries and approvals can't push a healthy run into CRASH_LOOP.
 */
export async function claimNext(db: Pick<Db, 'execute'>, workerId: string): Promise<Lease | null> {
  for (;;) {
    const res = await db.execute<{
      id: string;
      workspace_id: string;
      lease_token: number;
      reclaim_count: number;
    }>(sql`
      UPDATE runs SET
        status           = 'running',
        lease_owner      = ${workerId},
        lease_token      = lease_token + 1,
        lease_expires_at = now() + make_interval(secs => ${LEASE_SECONDS}),
        reclaim_count    = reclaim_count + CASE WHEN status = 'running' THEN 1 ELSE 0 END,
        started_at       = coalesce(started_at, now())
      WHERE id = (
        SELECT id FROM runs
         WHERE (status = 'queued' AND next_attempt_at <= now())
            OR (status = 'running' AND lease_expires_at < now())
         ORDER BY next_attempt_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1)
      RETURNING id, workspace_id, lease_token, reclaim_count`);
    const row = res.rows[0];
    if (!row) return null;
    const lease = { runId: row.id, workspaceId: row.workspace_id, leaseToken: Number(row.lease_token) };
    if (Number(row.reclaim_count) <= PLATFORM_LIMITS.crashLoopReclaims) return lease;
    // Poison run: it keeps killing workers. Stop it instead of executing it again.
    await db.execute(sql`
      UPDATE runs SET status = 'failed', failure_reason = 'CRASH_LOOP', finished_at = now(),
                      lease_owner = NULL, lease_expires_at = NULL
       WHERE id = ${lease.runId} AND lease_token = ${lease.leaseToken}`);
  }
}

/** Extends the lease. False means the lease was lost (another worker reclaimed the run). */
export async function heartbeat(db: Pick<Db, 'execute'>, lease: Lease): Promise<boolean> {
  const res = await db.execute(sql`
    UPDATE runs SET lease_expires_at = now() + make_interval(secs => ${LEASE_SECONDS})
     WHERE id = ${lease.runId} AND lease_token = ${lease.leaseToken} AND status = 'running'`);
  return (res.rowCount ?? 0) > 0;
}

/** On graceful shutdown: let any worker reclaim the run at once. */
export async function expireLease(db: Pick<Db, 'execute'>, lease: Lease): Promise<void> {
  await db.execute(sql`
    UPDATE runs SET lease_expires_at = now()
     WHERE id = ${lease.runId} AND lease_token = ${lease.leaseToken} AND status = 'running'`);
}

/**
 * Fencing: the first statement of every write transaction for a run. Locks the run row and checks the
 * lease token, so a stale worker (one whose lease expired and was reclaimed) can never commit anything.
 */
export async function fence(tx: Tx, lease: Lease): Promise<void> {
  const res = await tx.execute(sql`
    SELECT id FROM runs
     WHERE id = ${lease.runId} AND workspace_id = ${lease.workspaceId}
       AND lease_token = ${lease.leaseToken} AND status = 'running'
     FOR UPDATE`);
  if (res.rows.length === 0) throw new LeaseLostError(lease.runId);
}
