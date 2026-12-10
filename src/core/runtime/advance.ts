import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  loadConversationMessages,
  loadRun,
  loadRunSteps,
  loadToolCalls,
  loadVersionSpec,
  postSystemMessage,
  type RunRow,
} from '../../db/repos/runtime.js';
import { AppError } from '../errors.js';
import { QUOTA_EXHAUSTED_MESSAGE } from '../llm/quota.js';
import type { LlmOutcome, LlmProvider } from '../llm/types.js';
import { PLATFORM_LIMITS } from '../policy/platform.js';
import { agentSpecSchema, type AgentSpec } from '../spec/schema.js';
import type { Tx } from '../tools/types.js';
import { executeToolCall, type WarnLog } from './gateway/execute.js';
import { effectiveLimits } from './gateway/static.js';
import { fence, LeaseLostError, type Lease } from './lease.js';
import { buildRequest } from './request.js';

/**
 * The agent loop for one claimed run (SPEC §10.1). It reads its position from the database, so a fresh
 * claim after a crash, a retry wait or an approval resumes with exactly the same code path.
 */
export type RuntimeDeps = {
  db: Db;
  /** The provider fixed for the run (its llm_mode never changes). Real providers arrive in phase 3. */
  providerFor: (run: RunRow) => LlmProvider;
  retryDelaysMs: readonly number[];
  /** Warnings worth an operator's attention, such as a DB constraint firing inside a tool (D28). */
  log?: WarnLog;
};

export const REFUSAL_REPLY =
  "I'm not able to help with that here. I've passed your conversation to a member of our team.";
export const FAILURE_NOTICE =
  'The assistant could not finish this request. A member of our team will follow up.';

/** Wait before retrying after a per-minute AI limit: the minute window has rolled over by then. */
export const RATE_LIMIT_WAIT_SECONDS = 20;

const PENDING = new Set(['proposed', 'failed_retryable', 'awaiting_approval']);

export async function advance(deps: RuntimeDeps, lease: Lease): Promise<void> {
  for (;;) {
    const run = await loadRun(deps.db, lease.workspaceId, lease.runId);
    if (!run || run.status !== 'running' || run.leaseToken !== lease.leaseToken) return;
    const spec = agentSpecSchema.parse(await loadVersionSpec(deps.db, lease.workspaceId, run.agentVersionId));

    if (run.cancelRequested) return finish(deps.db, lease, run, { status: 'cancelled' });

    const calls = await loadToolCalls(deps.db, lease.workspaceId, run.id);
    const pending = calls.find((c) => c.callIndex === 0 && PENDING.has(c.status));
    if (pending) {
      if ((await executeToolCall(deps, lease, { spec, run, calls }, pending)) === 'stop') return;
      continue;
    }

    const limit = limitReached(spec, run);
    if (limit) return finish(deps.db, lease, run, { status: 'failed', reason: limit });

    let provider: LlmProvider;
    try {
      provider = deps.providerFor(run);
    } catch (err) {
      return finish(deps.db, lease, run, {
        status: 'failed',
        reason: err instanceof AppError ? err.code : 'LLM_ERROR',
      });
    }
    const steps = await loadRunSteps(deps.db, lease.workspaceId, run.id);
    const history = run.conversationId
      ? await loadConversationMessages(deps.db, lease.workspaceId, run.conversationId)
      : [];
    const request = buildRequest({ spec, run, provider, history, steps, calls });
    const started = Date.now();
    let outcome: LlmOutcome;
    try {
      outcome = await provider.generate(request, { purpose: 'agent_step', maxOutputTokens: 1024 });
    } catch (err) {
      // A per-minute limit (ours or the provider's) is a normal wait-and-retry (SPEC §12.4). The run is
      // re-queued without a reclaim; the next attempt reserves quota again (invariant 13).
      if (err instanceof AppError && err.code === 'RATE_LIMITED')
        return requeueAfter(deps.db, lease, RATE_LIMIT_WAIT_SECONDS);
      // FAKE_SCRIPT_MISSING is a hard error (invariant 8); QUOTA_EXHAUSTED ends the run with no retry.
      const reason = err instanceof AppError ? err.code : 'LLM_ERROR';
      return finish(deps.db, lease, run, { status: 'failed', reason });
    }
    const done = await commitLlmStep(deps.db, lease, run, outcome, Date.now() - started);
    if (done) return;
  }
}

function limitReached(spec: AgentSpec, run: RunRow): string | null {
  const l = effectiveLimits(spec);
  if (run.stepCount >= l.maxSteps) return 'LIMIT_STEPS';
  if (run.activeMs >= l.maxRunMs) return 'LIMIT_TIME';
  if (run.outputTokens >= l.maxOutputTokens) return 'LIMIT_TOKENS';
  if (run.denialStreak >= PLATFORM_LIMITS.consecutiveDenials) return 'LIMIT_DENIALS';
  return null;
}

/** Commit #1 (SPEC §10.1): the raw response, the normalized outcome and the proposed call, together. */
async function commitLlmStep(
  db: Db,
  lease: Lease,
  run: RunRow,
  out: LlmOutcome,
  ms: number,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await fence(tx, lease);
    const res = await tx.execute<{ idx: number }>(sql`
      UPDATE runs SET step_count = step_count + 1, active_ms = active_ms + ${ms},
             input_tokens = input_tokens + ${out.usage.inputTokens}, output_tokens = output_tokens + ${out.usage.outputTokens}
       WHERE id = ${run.id} RETURNING step_count - 1 AS idx`);
    const idx = Number(res.rows[0]?.idx);
    const normalized = { outcome: out.outcome, text: out.text ?? null, toolCalls: out.toolCalls ?? [] };
    await tx.execute(sql`
      INSERT INTO run_steps (id, workspace_id, run_id, step_index, kind, status, llm_raw_response, llm_normalized,
                             input_tokens, output_tokens, finished_at)
      VALUES (gen_random_uuid(), ${lease.workspaceId}, ${run.id}, ${idx}, 'llm', ${out.outcome},
              ${JSON.stringify(out.raw)}::jsonb, ${JSON.stringify(normalized)}::jsonb,
              ${out.usage.inputTokens}, ${out.usage.outputTokens}, now())`);

    if (out.outcome === 'tool_calls' && out.toolCalls?.length) {
      // One tool call per step (D3): the first is executed, every extra one gets an explicit 'skipped'.
      for (const [i, c] of out.toolCalls.entries()) {
        await tx.execute(sql`
          INSERT INTO tool_calls (id, workspace_id, run_id, step_index, call_index, tool_name, provider_call_id, args,
                                  idempotency_key, status)
          VALUES (gen_random_uuid(), ${lease.workspaceId}, ${run.id}, ${idx}, ${i}, ${c.name}, ${c.id},
                  ${JSON.stringify(c.args ?? null)}::jsonb, ${i === 0 ? `tc:${run.id}:${idx}` : null},
                  ${i === 0 ? 'proposed' : 'skipped'})`);
      }
      return false;
    }
    if (out.outcome === 'final_text' && out.text) {
      await reply(tx, lease, run, out.text);
      await finishIn(tx, lease, run, {
        status: 'succeeded',
        outcome: (await handedOff(tx, run)) ? 'handed_off' : 'replied',
      });
      return true;
    }
    if (out.outcome === 'refused') {
      await reply(tx, lease, run, REFUSAL_REPLY);
      if (run.conversationId) {
        await tx.execute(
          sql`UPDATE conversations SET status = 'needs_human' WHERE id = ${run.conversationId} AND workspace_id = ${lease.workspaceId}`,
        );
      }
      await finishIn(tx, lease, run, { status: 'succeeded', outcome: 'handed_off' });
      return true;
    }
    await finishIn(tx, lease, run, {
      status: 'failed',
      reason: out.outcome === 'truncated' ? 'LLM_OUTPUT_TRUNCATED' : 'LLM_EMPTY_RESPONSE',
    });
    return true;
  });
}

/** The agent's final reply. The partial unique index allows one per run, so a replay can't post twice. */
async function reply(tx: Tx, lease: Lease, run: RunRow, text: string): Promise<void> {
  if (!run.conversationId) return;
  await tx.execute(sql`
    INSERT INTO messages (id, workspace_id, conversation_id, role, content, run_id)
    VALUES (gen_random_uuid(), ${lease.workspaceId}, ${run.conversationId}, 'agent', ${text}, ${run.id})`);
}

async function handedOff(tx: Tx, run: RunRow): Promise<boolean> {
  const res = await tx.execute(sql`
    SELECT 1 FROM tool_calls WHERE run_id = ${run.id} AND tool_name = 'handoff_to_human' AND status = 'succeeded' LIMIT 1`);
  return res.rows.length > 0;
}

type Finish =
  { status: 'succeeded'; outcome: string } | { status: 'failed'; reason: string } | { status: 'cancelled' };

async function finishIn(tx: Tx, lease: Lease, run: RunRow, f: Finish): Promise<void> {
  await tx.execute(sql`
    UPDATE runs SET status = ${f.status}, outcome = ${f.status === 'succeeded' ? f.outcome : null},
           failure_reason = ${f.status === 'failed' ? f.reason : null}, finished_at = now(),
           lease_owner = NULL, lease_expires_at = NULL
     WHERE id = ${run.id} AND workspace_id = ${lease.workspaceId}`);
  if (f.status === 'failed' && run.conversationId) {
    const notice = f.reason === 'QUOTA_EXHAUSTED' ? QUOTA_EXHAUSTED_MESSAGE : FAILURE_NOTICE;
    await postSystemMessage(tx, lease.workspaceId, run.conversationId, run.id, notice);
  }
}

/** Gives the run back to the queue, to be picked up again after a wait (not counted as a reclaim). */
async function requeueAfter(db: Db, lease: Lease, seconds: number): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await fence(tx, lease);
      await tx.execute(sql`
        UPDATE runs SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL,
               next_attempt_at = now() + make_interval(secs => ${seconds})
         WHERE id = ${lease.runId}`);
    });
  } catch (err) {
    if (!(err instanceof LeaseLostError)) throw err;
  }
}

async function finish(db: Db, lease: Lease, run: RunRow, f: Finish): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await fence(tx, lease);
      await finishIn(tx, lease, run, f);
    });
  } catch (err) {
    if (!(err instanceof LeaseLostError)) throw err;
  }
}
