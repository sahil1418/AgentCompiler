import type { Db } from '../../db/client.js';
import { AppError } from '../errors.js';
import {
  markAppDayExhausted,
  QUOTA_EXHAUSTED_MESSAGE,
  reserveQuota,
  settleQuota,
  type QuotaLimits,
} from './quota.js';
import type { LlmProvider, NeutralRequest } from './types.js';

/**
 * A provider's rate-limit answer, classified by the adapter from the error body or headers
 * (SPEC §12.2 point 5): 'minute' is retried after a wait, 'day' ends real AI for the day.
 */
export class ProviderLimitError extends Error {
  constructor(
    readonly window: 'minute' | 'day',
    message: string,
  ) {
    super(message);
    this.name = 'ProviderLimitError';
  }
}

/** Conservative input estimate (characters ÷ 3) plus the output cap, as SPEC §12.4 sets it. */
export function estimateTokens(req: NeutralRequest, maxOutputTokens: number): number {
  return Math.ceil(JSON.stringify(req).length / 3) + maxOutputTokens;
}

type QuotaDeps = { db: Db; limits: QuotaLimits; workspaceId: string; runId: string | null };

/**
 * One real AI attempt under the quota (SPEC §12.4): reserve first, then call, then settle to actual
 * usage. A provider daily limit marks the app day full and becomes QUOTA_EXHAUSTED; a per-minute
 * limit becomes RATE_LIMITED (the caller waits and retries, reserving again).
 */
export async function callWithQuota<T extends { usage: { inputTokens: number; outputTokens: number } }>(
  deps: QuotaDeps,
  meta: { purpose: 'compile' | 'agent_step' | 'improve'; provider: string; model: string; estimate: number },
  call: () => Promise<T>,
): Promise<T> {
  const { callId } = await reserveQuota(
    deps.db,
    deps.limits,
    {
      workspaceId: deps.workspaceId,
      runId: deps.runId,
      purpose: meta.purpose,
      provider: meta.provider,
      model: meta.model,
    },
    meta.estimate,
  );
  try {
    const out = await call();
    await settleQuota(deps.db, callId, { ok: true, usage: out.usage });
    return out;
  } catch (err) {
    if (err instanceof ProviderLimitError) {
      await settleQuota(deps.db, callId, {
        ok: false,
        errorCode: `PROVIDER_LIMIT_${err.window.toUpperCase()}`,
      });
      if (err.window === 'day') {
        await markAppDayExhausted(deps.db, deps.limits);
        throw new AppError('QUOTA_EXHAUSTED', QUOTA_EXHAUSTED_MESSAGE, 429);
      }
      throw new AppError('RATE_LIMITED', 'The AI is busy right now. Retrying shortly.', 429);
    }
    await settleQuota(deps.db, callId, {
      ok: false,
      errorCode: err instanceof AppError ? err.code : 'LLM_ERROR',
    });
    throw err;
  }
}

/**
 * Wraps a REAL provider so every attempt, retries included, goes through the quota reservation first
 * (invariant 13). Fake providers are never wrapped: fake mode never consumes quota (T-QUO-05).
 */
export function withQuota(provider: LlmProvider, deps: QuotaDeps): LlmProvider {
  if (provider.mode !== 'real') throw new Error('withQuota is for real providers only');
  return {
    provider: provider.provider,
    model: provider.model,
    mode: provider.mode,
    replayTurn: (raw) => provider.replayTurn(raw),
    generate: (req, opts) =>
      callWithQuota(
        deps,
        {
          purpose: opts.purpose,
          provider: provider.provider,
          model: provider.model,
          estimate: estimateTokens(req, opts.maxOutputTokens),
        },
        () => provider.generate(req, opts),
      ),
  };
}
