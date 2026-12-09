import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { writeAudit } from '../../db/repos/audit.js';
import { AppError } from '../errors.js';
import { expireOverdueApprovals } from '../runtime/sweep.js';

/**
 * Approval decisions (SPEC §11). A decision is one conditional UPDATE, so it happens at most once and
 * never after expiry, and the run's starter can never approve their own run (D11, invariant 7). The
 * frozen arguments are not touched here: the runtime re-checks and executes exactly those.
 */
export type Decision = 'approved' | 'rejected';
export type DecideInput = {
  workspaceId: string;
  approvalId: string;
  userId: string;
  decision: Decision;
  note?: string;
};

export async function decideApproval(db: Db, input: DecideInput): Promise<{ runId: string }> {
  const { workspaceId, approvalId, userId, decision } = input;
  const note = input.note?.trim() || null;
  // Expire on decide (committed on its own): a past-due approval becomes 'expired' and its run is
  // queued to receive APPROVAL_EXPIRED, even if no sweeper ran while the app slept.
  await expireOverdueApprovals(db, workspaceId);
  return db.transaction(async (tx) => {
    const res = await tx.execute<{ run_id: string; amount_paise: number | null }>(sql`
      UPDATE approvals a SET status = ${decision}, decided_by = ${userId}, decided_at = now(), note = ${note}
       WHERE a.id = ${approvalId} AND a.workspace_id = ${workspaceId}
         AND a.status = 'pending' AND a.expires_at > now()
         AND NOT EXISTS (SELECT 1 FROM runs r
                          WHERE r.id = a.run_id AND r.workspace_id = a.workspace_id
                            AND r.started_by_user_id = ${userId})
      RETURNING a.run_id, a.amount_paise`);
    const row = res.rows[0];
    if (!row) throw await whyNot(tx, input);
    // The run continues through the queue; its worker re-checks on locked rows before executing.
    await tx.execute(sql`
      UPDATE runs SET status = 'queued', next_attempt_at = now()
       WHERE id = ${row.run_id} AND workspace_id = ${workspaceId} AND status = 'waiting_approval'`);
    await writeAudit(tx, {
      workspaceId,
      actorType: 'user',
      actorId: userId,
      action: `approval_${decision}`,
      targetType: 'approval',
      targetId: approvalId,
      details: { runId: row.run_id, amountPaise: row.amount_paise, note },
    });
    return { runId: row.run_id };
  });
}

/** Explains a refused decision. Runs in the same transaction, after the conditional update matched nothing. */
async function whyNot(tx: Pick<Db, 'execute'>, input: DecideInput): Promise<AppError> {
  const res = await tx.execute<{ status: string; overdue: boolean; started_by: string | null }>(sql`
    SELECT a.status, a.expires_at <= now() AS overdue, r.started_by_user_id AS started_by
      FROM approvals a JOIN runs r ON r.id = a.run_id AND r.workspace_id = a.workspace_id
     WHERE a.id = ${input.approvalId} AND a.workspace_id = ${input.workspaceId}`);
  const a = res.rows[0];
  if (!a) return new AppError('NOT_FOUND', 'Not found.', 404);
  if (a.status === 'pending' && a.started_by === input.userId) {
    return new AppError('SELF_APPROVAL', 'You started this run, so another approver must decide it.', 403);
  }
  if (a.status === 'expired' || (a.status === 'pending' && a.overdue)) {
    return new AppError('APPROVAL_EXPIRED', 'This approval has expired. The agent has been told.', 409);
  }
  return new AppError('ALREADY_DECIDED', `This approval was already ${a.status}.`, 409);
}

/** Expires overdue approvals in a workspace before any read, so a reader never sees a stale 'pending'. */
export async function expireOnRead(db: Db, workspaceId: string, wake: () => void): Promise<void> {
  if ((await expireOverdueApprovals(db, workspaceId)) > 0) wake();
}
