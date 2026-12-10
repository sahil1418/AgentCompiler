import { sql, type SQL } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { AppError } from '../errors.js';

/** SPEC §12.4. Values are config, set at about 80% of the provider limits read from its console. */
export type QuotaLimits = {
  /** The provider's daily reset time zone, e.g. 'America/Los_Angeles' for Gemini. */
  dayResetTz: string;
  appPerMinuteRequests: number;
  appPerDay: { requests: number; tokens: number };
  /** A slice of the app-wide day that demo workspaces can't use (they see appPerDay − ownerReserve). */
  ownerReserve: { requests: number; tokens: number };
  workspacePerDay: { requests: number; tokens: number };
  visitorPerDay: { requests: number; tokens: number };
};

export type QuotaCallContext = {
  workspaceId: string;
  runId: string | null;
  purpose: 'compile' | 'agent_step' | 'improve';
  provider: string;
  model: string;
};

/** The fixed message for a used-up day (SPEC §12.4). */
/** Per-minute limit (ours or the provider's). Runs wait and retry by themselves; compiles are retried by hand. */
export const RATE_LIMITED_MESSAGE =
  'The free AI tier allows only a few requests a minute. Wait a minute and try again; nothing was lost.';

export const QUOTA_EXHAUSTED_MESSAGE =
  "Real AI has used today's free limit. Anything already confirmed stays in place. To keep going, start " +
  'a new conversation or compile in fake-AI mode and pick a preset (no AI quota needed), or come back ' +
  'after the daily reset at 00:00 UTC.';

const NO_TOKEN_LIMIT = Number.MAX_SAFE_INTEGER;
type Limit = { requests: number; tokens: number };
type Scope = { scope: 'app' | 'workspace' | 'visitor'; key: string; kind: 'minute' | 'day'; limit: Limit };

const dayStartSql = (tz: string): SQL =>
  sql`(date_trunc('day', now() AT TIME ZONE ${tz}) AT TIME ZONE ${tz})`;

async function workspaceInfo(db: Pick<Db, 'execute'>, workspaceId: string) {
  const r = await db.execute<{ kind: string; visitor_key: string | null }>(
    sql`SELECT kind, visitor_key FROM workspaces WHERE id = ${workspaceId}`,
  );
  const row = r.rows[0];
  if (!row) throw new AppError('NOT_FOUND', 'Workspace not found.', 404);
  return { demo: row.kind === 'demo', visitorKey: row.kind === 'demo' ? row.visitor_key : null };
}

function appDayLimit(limits: QuotaLimits, demo: boolean): Limit {
  if (!demo) return limits.appPerDay;
  return {
    requests: Math.max(0, limits.appPerDay.requests - limits.ownerReserve.requests),
    tokens: Math.max(0, limits.appPerDay.tokens - limits.ownerReserve.tokens),
  };
}

/** Fixed order (app, workspace, visitor) so concurrent reservations lock rows in the same order: no deadlocks. */
function scopesFor(
  limits: QuotaLimits,
  workspaceId: string,
  demo: boolean,
  visitorKey: string | null,
): Scope[] {
  const scopes: Scope[] = [
    {
      scope: 'app',
      key: 'app',
      kind: 'minute',
      limit: { requests: limits.appPerMinuteRequests, tokens: NO_TOKEN_LIMIT },
    },
    { scope: 'app', key: 'app', kind: 'day', limit: appDayLimit(limits, demo) },
    { scope: 'workspace', key: workspaceId, kind: 'day', limit: limits.workspacePerDay },
  ];
  if (visitorKey)
    scopes.push({ scope: 'visitor', key: visitorKey, kind: 'day', limit: limits.visitorPerDay });
  return scopes;
}

/**
 * Reserves one real AI attempt (retries included) before it is made, in one transaction. Each scope's
 * counter row is bumped only if the bump stays within its limit; the conditional upsert locks the row,
 * so concurrent attempts can't overshoot (T-QUO-01). Any scope full → everything rolls back.
 */
export async function reserveQuota(
  db: Db,
  limits: QuotaLimits,
  ctx: QuotaCallContext,
  estimateTokens: number,
): Promise<{ callId: string }> {
  return db.transaction(async (tx) => {
    const { demo, visitorKey } = await workspaceInfo(tx, ctx.workspaceId);
    const d = await tx.execute<{ day: string }>(sql`SELECT ${dayStartSql(limits.dayResetTz)}::text AS day`);
    const day = d.rows[0]!.day; // SELECT without FROM always returns one row
    for (const s of scopesFor(limits, ctx.workspaceId, demo, visitorKey)) {
      const start = s.kind === 'minute' ? sql`date_trunc('minute', now())` : sql`${day}::timestamptz`;
      const r = await tx.execute(sql`
        INSERT INTO llm_quota_windows (scope, scope_key, window_kind, window_start, requests, tokens)
        SELECT ${s.scope}, ${s.key}, ${s.kind}, ${start}, 1, ${estimateTokens}::bigint
         WHERE 1 <= ${s.limit.requests} AND ${estimateTokens}::bigint <= ${s.limit.tokens}::bigint
        ON CONFLICT (scope, scope_key, window_kind, window_start) DO UPDATE
          SET requests = llm_quota_windows.requests + 1, tokens = llm_quota_windows.tokens + EXCLUDED.tokens
          WHERE llm_quota_windows.requests + 1 <= ${s.limit.requests}
            AND llm_quota_windows.tokens + EXCLUDED.tokens <= ${s.limit.tokens}::bigint
        RETURNING requests`);
      if (r.rows.length === 0) {
        if (s.kind === 'minute') {
          throw new AppError('RATE_LIMITED', RATE_LIMITED_MESSAGE, 429);
        }
        throw new AppError('QUOTA_EXHAUSTED', QUOTA_EXHAUSTED_MESSAGE, 429);
      }
    }
    const ins = await tx.execute<{ id: string }>(sql`
      INSERT INTO llm_calls (id, workspace_id, run_id, purpose, provider, model, reserved_tokens, day_start, visitor_key)
      VALUES (gen_random_uuid(), ${ctx.workspaceId}, ${ctx.runId}, ${ctx.purpose}, ${ctx.provider}, ${ctx.model},
              ${estimateTokens}, ${day}::timestamptz, ${visitorKey})
      RETURNING id`);
    return { callId: ins.rows[0]!.id }; // INSERT … RETURNING always returns the row
  });
}

/**
 * After the attempt: day token counters move from the estimate to actual usage. The request count
 * stays, so every real attempt counts, successful or not (T-QUO-02). Unknown usage keeps the estimate.
 */
export async function settleQuota(
  db: Db,
  callId: string,
  result: { ok: boolean; usage?: { inputTokens: number; outputTokens: number }; errorCode?: string },
): Promise<void> {
  await db.transaction(async (tx) => {
    const r = await tx.execute<{
      workspace_id: string;
      reserved_tokens: number;
      day_start: string;
      visitor_key: string | null;
    }>(sql`SELECT workspace_id, reserved_tokens, day_start::text AS day_start, visitor_key
             FROM llm_calls WHERE id = ${callId} AND status = 'reserved' FOR UPDATE`);
    const call = r.rows[0];
    if (!call) return; // already settled
    const actual = result.usage ? result.usage.inputTokens + result.usage.outputTokens : call.reserved_tokens;
    const delta = actual - call.reserved_tokens;
    if (delta !== 0) {
      await tx.execute(sql`
        UPDATE llm_quota_windows SET tokens = tokens + ${delta}
         WHERE window_kind = 'day' AND window_start = ${call.day_start}::timestamptz
           AND ((scope = 'app' AND scope_key = 'app')
             OR (scope = 'workspace' AND scope_key = ${call.workspace_id})
             OR (scope = 'visitor' AND scope_key = ${call.visitor_key ?? ''}))`);
    }
    await tx.execute(sql`
      UPDATE llm_calls SET status = ${result.ok ? 'succeeded' : 'failed'}, error_code = ${result.errorCode ?? null},
             input_tokens = ${result.usage?.inputTokens ?? null}, output_tokens = ${result.usage?.outputTokens ?? null},
             settled_at = now()
       WHERE id = ${callId}`);
  });
}

/** On a provider daily-limit 429: the app-wide day is marked full, so no more calls go out today. */
export async function markAppDayExhausted(db: Db, limits: QuotaLimits): Promise<void> {
  await db.execute(sql`
    INSERT INTO llm_quota_windows (scope, scope_key, window_kind, window_start, requests, tokens)
    VALUES ('app', 'app', 'day', ${dayStartSql(limits.dayResetTz)}, ${limits.appPerDay.requests}, 0)
    ON CONFLICT (scope, scope_key, window_kind, window_start) DO UPDATE
      SET requests = GREATEST(llm_quota_windows.requests, EXCLUDED.requests)`);
}

export type QuotaRemaining = {
  requestsLeft: number;
  tokensLeft: number;
  scopes: { scope: string; requestsLeft: number; tokensLeft: number }[];
};

/** What a real-mode action in this workspace can still use today: the tightest day scope wins (GET /quota). */
export async function remainingQuota(
  db: Db,
  limits: QuotaLimits,
  workspaceId: string,
): Promise<QuotaRemaining> {
  const { demo, visitorKey } = await workspaceInfo(db, workspaceId);
  const scopes = scopesFor(limits, workspaceId, demo, visitorKey).filter((s) => s.kind === 'day');
  const out: QuotaRemaining['scopes'] = [];
  for (const s of scopes) {
    const r = await db.execute<{ requests: number; tokens: string }>(sql`
      SELECT requests, tokens::text AS tokens FROM llm_quota_windows
       WHERE scope = ${s.scope} AND scope_key = ${s.key} AND window_kind = 'day'
         AND window_start = ${dayStartSql(limits.dayResetTz)}`);
    const used = r.rows[0];
    out.push({
      scope: s.scope,
      requestsLeft: Math.max(0, s.limit.requests - Number(used?.requests ?? 0)),
      tokensLeft: Math.max(0, s.limit.tokens - Number(used?.tokens ?? 0)),
    });
  }
  return {
    requestsLeft: Math.min(...out.map((s) => s.requestsLeft)),
    tokensLeft: Math.min(...out.map((s) => s.tokensLeft)),
    scopes: out,
  };
}

/** Real-mode actions that can't fit are refused before they start, with the fixed message (§12.4). */
export async function requireQuotaLeft(db: Db, limits: QuotaLimits, workspaceId: string): Promise<void> {
  const r = await remainingQuota(db, limits, workspaceId);
  if (r.requestsLeft < 1) throw new AppError('QUOTA_EXHAUSTED', QUOTA_EXHAUSTED_MESSAGE, 429);
}
