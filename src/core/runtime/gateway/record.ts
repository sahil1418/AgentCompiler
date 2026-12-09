import { sql } from 'drizzle-orm';
import type { ToolCallRow } from '../../../db/repos/runtime.js';
import type { Tx } from '../../tools/types.js';
import type { Lease } from '../lease.js';

/** The final outcome of one tool call attempt, recorded together with its step (SPEC §10.6). */
export type ToolOutcome =
  | { status: 'succeeded'; result: unknown; decision?: unknown }
  | {
      status: 'denied' | 'failed' | 'rejected' | 'expired';
      error: { code: string; message: string };
      decision?: unknown;
    };

/**
 * Records the outcome, a 'tool' step and the run counters. Must run inside the fenced transaction of
 * the attempt, so the effect, the result and the checkpoint commit together.
 */
export async function recordToolOutcome(
  tx: Tx,
  lease: Lease,
  call: ToolCallRow,
  outcome: ToolOutcome,
): Promise<void> {
  const executed = outcome.status === 'succeeded' || outcome.status === 'failed';
  const denied = outcome.status === 'denied';
  const result = outcome.status === 'succeeded' ? JSON.stringify(outcome.result) : null;
  const error = outcome.status === 'succeeded' ? null : JSON.stringify(outcome.error);
  await tx.execute(sql`
    UPDATE tool_calls SET status = ${outcome.status}, result = ${result}::jsonb, error = ${error}::jsonb,
           policy_decision = coalesce(${outcome.decision === undefined ? null : JSON.stringify(outcome.decision)}::jsonb, policy_decision),
           attempts = attempts + ${executed ? 1 : 0}, updated_at = now()
     WHERE id = ${call.id}`);
  const res = await tx.execute<{ idx: number }>(sql`
    UPDATE runs SET step_count = step_count + 1,
           tool_call_count = tool_call_count + ${executed ? 1 : 0},
           denial_streak = CASE WHEN ${denied} THEN denial_streak + 1 ELSE 0 END
     WHERE id = ${lease.runId}
     RETURNING step_count - 1 AS idx`);
  await tx.execute(sql`
    INSERT INTO run_steps (id, workspace_id, run_id, step_index, kind, status, error, finished_at)
    VALUES (gen_random_uuid(), ${lease.workspaceId}, ${lease.runId}, ${Number(res.rows[0]?.idx)}, 'tool', ${outcome.status},
            ${error}::jsonb, now())`);
}
