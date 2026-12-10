import { sql } from 'drizzle-orm';
import type { Db } from '../../../db/client.js';
import { pgErrorOf } from '../../../db/errors.js';
import {
  loadApprovalForToolCall,
  postSystemMessage,
  type RunRow,
  type ToolCallRow,
} from '../../../db/repos/runtime.js';
import { writeAudit } from '../../../db/repos/audit.js';
import { AppError } from '../../errors.js';
import { PLATFORM_LIMITS } from '../../policy/platform.js';
import type { AgentSpec } from '../../spec/schema.js';
import type { PolicyDecision, ToolContext, Tx } from '../../tools/types.js';
import { fence, LeaseLostError, type Lease } from '../lease.js';
import { recordToolOutcome, type ToolOutcome } from './record.js';
import { preview, staticCheck, type StaticOk } from './static.js';

/**
 * Gateway steps 6–10 (SPEC §9.5, §10.6): one transaction that fences the lease, locks the data rows,
 * rechecks on the locked rows, then either creates an approval or runs the handler and records the
 * result. The effect and the checkpoint commit together (invariant 4), so a tool runs exactly once.
 */
export type WarnLog = { warn: (obj: object, msg: string) => void };
export type GatewayDeps = { db: Db; retryDelaysMs: readonly number[]; log?: WarnLog };
export type RunScope = { spec: AgentSpec; run: RunRow; calls: ToolCallRow[] };
/** continue: the next LLM step can run. stop: the run left 'running' (retry wait or approval). */
export type ToolStep = 'continue' | 'stop';

export const HOLDING_MESSAGE =
  'Your request needs a quick check by a member of our team. We will continue as soon as it is approved.';

/**
 * Errors worth retrying (SPEC §10.8, D28): serialization failure, deadlock, lock or statement timeout.
 * Everything else, including unique (23505), check (23514) and foreign-key (23503) violations, is
 * permanent.
 */
const TRANSIENT_PG = new Set(['40001', '40P01', '55P03', '57014']);
class TransientToolError extends AppError {
  constructor(message: string) {
    super('TRANSIENT', message, 503);
  }
}

function ctxFor(tx: Tx, lease: Lease, scope: RunScope, call: ToolCallRow): ToolContext {
  return {
    db: tx,
    workspaceId: lease.workspaceId,
    customerId: scope.run.actingCustomerId,
    conversationId: scope.run.conversationId,
    runId: lease.runId,
    toolCallId: call.id,
    idempotencyKey: call.idempotencyKey ?? `tc:${call.runId}:${call.stepIndex}`,
  };
}

export async function executeToolCall(
  deps: GatewayDeps,
  lease: Lease,
  scope: RunScope,
  call: ToolCallRow,
): Promise<ToolStep> {
  const { db } = deps;
  const deny = (code: string, reason: string, decision?: unknown) =>
    commitOutcome(db, lease, call, { status: 'denied', error: { code, message: reason }, decision });

  // A decided approval: rejected or expired goes back to the model as an error; approved re-runs 1–8.
  let approvedArgs: unknown = null;
  let approvedAmount: number | null = null;
  // Looked up whatever the call's status: an approved call that then failed transiently is retried
  // as 'failed_retryable' and must still execute under its approval, not ask for a second one.
  const approval = await loadApprovalForToolCall(db, lease.workspaceId, call.id);
  if (approval) {
    if (approval.status === 'rejected') {
      const note = approval.note ? ` Note: ${approval.note}` : '';
      return commitOutcome(db, lease, call, {
        status: 'rejected',
        error: { code: 'APPROVAL_REJECTED', message: `An approver rejected this request.${note}` },
      });
    }
    if (approval.status === 'expired') {
      return commitOutcome(db, lease, call, {
        status: 'expired',
        error: { code: 'APPROVAL_EXPIRED', message: 'Nobody decided on the approval in time.' },
      });
    }
    if (approval.status !== 'approved') return parkForApproval(db, lease);
    approvedArgs = approval.requestedArgs;
    approvedAmount = approval.amountPaise;
  }

  // Steps 1–4 (static), then 5 (read-only preview: a denial here is final, an allow authorizes nothing).
  const counters = {
    stepCount: scope.run.stepCount,
    toolCallCount: scope.run.toolCallCount,
    activeMs: scope.run.activeMs,
    outputTokens: scope.run.outputTokens,
    sameToolSucceeded: scope.calls.filter((c) => c.toolName === call.toolName && c.status === 'succeeded')
      .length,
  };
  const checked = staticCheck(scope.spec, { name: call.toolName, args: approvedArgs ?? call.args }, counters);
  if (checked.kind === 'deny') return deny(checked.code, checked.reason);
  const previewed = await preview(ctxFor(db, lease, scope, call), checked);
  if (previewed.kind === 'deny') return deny(previewed.code, previewed.reason, previewed);

  try {
    if (await consumeFault(db, lease.workspaceId, call.toolName))
      throw new TransientToolError('Injected fault (test).');
    return await db.transaction(async (tx) => {
      await fence(tx, lease); // step 6
      if (!(await lockCall(tx, call))) return 'continue'; // already handled by an earlier attempt
      const ctx = ctxFor(tx, lease, scope, call);
      const decision: PolicyDecision = checked.tool.recheck // steps 7–8, rows locked inside recheck
        ? await checked.tool.recheck(ctx, checked.args, checked.policy, { lock: true })
        : { kind: 'allow', needsApproval: false, summary: call.toolName };
      if (decision.kind === 'deny') {
        await recordToolOutcome(tx, lease, call, {
          status: 'denied',
          error: { code: decision.code, message: decision.reason },
          decision,
        });
        return 'continue';
      }
      if (approvedArgs !== null && decision.amountPaise !== (approvedAmount ?? undefined)) {
        const reason =
          'The order changed after the approval was requested, so the approved amount no longer applies.';
        await recordToolOutcome(tx, lease, call, {
          status: 'denied',
          error: { code: 'STATE_CHANGED', message: reason },
          decision,
        });
        return 'continue';
      }
      if (decision.needsApproval && approvedArgs === null) {
        await requestApproval(tx, lease, scope, call, checked, decision); // step 9
        return 'stop';
      }
      const result = await checked.tool.handler(ctx, checked.args, checked.policy); // step 10
      await recordToolOutcome(tx, lease, call, {
        status: 'succeeded',
        result: checked.tool.result.parse(result),
        decision,
      });
      return 'continue';
    });
  } catch (err) {
    if (err instanceof LeaseLostError) throw err;
    const pgErr = pgErrorOf(err);
    if (err instanceof TransientToolError || (pgErr && TRANSIENT_PG.has(pgErr.code))) {
      return retryOrFail(deps, lease, call, checked);
    }
    // Permanent (D28): unique, check and foreign-key violations, and anything else not listed as
    // transient. The tool transaction has already rolled back in full. The failure is recorded in a
    // separate fenced transaction, audited and logged, and returned to the model; never retried. A
    // constraint firing here means the gateway's own recheck missed something (invariant 5).
    return recordPermanentFailure(deps, lease, call, err);
  }
}

async function recordPermanentFailure(
  deps: GatewayDeps,
  lease: Lease,
  call: ToolCallRow,
  err: unknown,
): Promise<ToolStep> {
  const pgErr = pgErrorOf(err);
  const code = pgErr
    ? `DB_${pgErr.constraint ?? pgErr.code}`
    : err instanceof AppError
      ? err.code
      : 'TOOL_ERROR';
  const details = {
    runId: lease.runId,
    toolName: call.toolName,
    code,
    sqlState: pgErr?.code ?? null,
    constraint: pgErr?.constraint ?? null,
  };
  deps.log?.warn(details, 'tool failed permanently (not retried)');
  await deps.db.transaction(async (tx) => {
    await fence(tx, lease);
    if (!(await lockCall(tx, call))) return;
    await recordToolOutcome(tx, lease, call, {
      status: 'failed',
      error: { code, message: 'The tool failed and nothing was changed.' },
    });
    await writeAudit(tx, {
      workspaceId: lease.workspaceId,
      actorType: 'system',
      actorId: null,
      action: 'tool_failed_permanently',
      targetType: 'tool_call',
      targetId: call.id,
      details,
    });
  });
  return 'continue';
}

async function commitOutcome(
  db: Db,
  lease: Lease,
  call: ToolCallRow,
  outcome: ToolOutcome,
): Promise<ToolStep> {
  await db.transaction(async (tx) => {
    await fence(tx, lease);
    if (await lockCall(tx, call)) await recordToolOutcome(tx, lease, call, outcome);
  });
  return 'continue';
}

/** Locks the tool call and confirms it is still waiting to be executed by this attempt. */
async function lockCall(tx: Tx, call: ToolCallRow): Promise<boolean> {
  const res = await tx.execute<{ status: string }>(sql`
    SELECT status FROM tool_calls WHERE id = ${call.id} AND workspace_id = ${call.workspaceId} FOR UPDATE`);
  return res.rows[0]?.status === call.status;
}

/** A fault set from the test console or an eval case (demo and sandbox workspaces only, DB trigger). */
async function consumeFault(db: Db, workspaceId: string, toolName: string): Promise<boolean> {
  const res = await db.execute(sql`
    UPDATE fault_injections SET remaining = remaining - 1
     WHERE id = (SELECT id FROM fault_injections
                  WHERE workspace_id = ${workspaceId} AND tool_name = ${toolName} AND remaining > 0
                  ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED)
     RETURNING id`);
  return res.rows.length > 0;
}

async function retryOrFail(
  deps: GatewayDeps,
  lease: Lease,
  call: ToolCallRow,
  checked: StaticOk,
): Promise<ToolStep> {
  const attempt = call.attempts + 1;
  const max = Math.min(checked.tool.retry.maxAttempts, PLATFORM_LIMITS.toolRetryAttempts);
  if (attempt >= max) {
    const message = `The tool failed ${attempt} times with a temporary error. Nothing was changed.`;
    return commitOutcome(deps.db, lease, call, { status: 'failed', error: { code: 'TOOL_FAILED', message } });
  }
  const delayMs = deps.retryDelaysMs[attempt - 1] ?? deps.retryDelaysMs.at(-1) ?? 1000;
  await deps.db.transaction(async (tx) => {
    await fence(tx, lease);
    await tx.execute(sql`
      UPDATE tool_calls SET status = 'failed_retryable', attempts = attempts + 1, updated_at = now(),
             error = ${JSON.stringify({ code: 'TRANSIENT', message: 'Temporary failure, will retry.' })}::jsonb
       WHERE id = ${call.id}`);
    // A normal re-queue: the lease is given up, so the next claim does not count as a reclaim.
    await tx.execute(sql`
      UPDATE runs SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL,
             next_attempt_at = now() + make_interval(secs => ${delayMs / 1000})
       WHERE id = ${lease.runId}`);
  });
  return 'stop';
}

async function requestApproval(
  tx: Tx,
  lease: Lease,
  scope: RunScope,
  call: ToolCallRow,
  checked: StaticOk,
  decision: Extract<PolicyDecision, { kind: 'allow' }>,
) {
  await tx.execute(sql`
    INSERT INTO approvals (id, workspace_id, run_id, tool_call_id, requested_args, amount_paise, summary, expires_at)
    VALUES (gen_random_uuid(), ${lease.workspaceId}, ${lease.runId}, ${call.id}, ${JSON.stringify(checked.args)}::jsonb,
            ${decision.amountPaise ?? null}, ${decision.summary},
            now() + make_interval(hours => ${PLATFORM_LIMITS.approvalExpiryHours}))`);
  await tx.execute(sql`
    UPDATE tool_calls SET status = 'awaiting_approval', policy_decision = ${JSON.stringify(decision)}::jsonb, updated_at = now()
     WHERE id = ${call.id}`);
  await tx.execute(sql`
    UPDATE runs SET status = 'waiting_approval', lease_owner = NULL, lease_expires_at = NULL WHERE id = ${lease.runId}`);
  if (scope.run.conversationId) {
    await postSystemMessage(tx, lease.workspaceId, scope.run.conversationId, lease.runId, HOLDING_MESSAGE);
  }
}

/** Still pending (should not be claimable): put the run back to waiting and give up the lease. */
async function parkForApproval(db: Db, lease: Lease): Promise<ToolStep> {
  await db.transaction(async (tx) => {
    await fence(tx, lease);
    await tx.execute(sql`
      UPDATE runs SET status = 'waiting_approval', lease_owner = NULL, lease_expires_at = NULL WHERE id = ${lease.runId}`);
  });
  return 'stop';
}
