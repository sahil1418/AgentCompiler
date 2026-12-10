import type { Env } from '../../config/env.js';
import type { Db } from '../../db/client.js';
import type { CompilerModel } from '../compiler/types.js';
import { DEMO_SUPPORT_SPEC } from '../../seed/support-spec.js';
import { realCompilerModel } from './compiler-model.js';
import { withQuota } from './gated.js';
import { createGroqClient } from './groq.js';
import { quotaLimitsFrom } from './limits-config.js';
import type { QuotaLimits } from './quota.js';
import type { LlmProvider } from './types.js';

/**
 * Real AI as the rest of the app sees it (SPEC §12.1): no provider names outside src/core/llm.
 * Every model call made through it goes through the quota first (invariant 13).
 */
export type RealAi = {
  provider: string;
  model: string;
  limits: QuotaLimits;
  agentProvider(db: Db, workspaceId: string, runId: string): LlmProvider;
  compilerModel(db: Db, workspaceId: string): CompilerModel;
};

/** Null unless LLM_PROVIDER=groq and its key are set (Gemini is on the cut list, D1). */
export function createRealAi(env: Env): RealAi | null {
  if (env.LLM_PROVIDER !== 'groq' || !env.GROQ_API_KEY) return null;
  const client = createGroqClient({ apiKey: env.GROQ_API_KEY, model: env.GROQ_MODEL });
  const limits = quotaLimitsFrom({
    requestsPerDay: env.GROQ_REQUESTS_PER_DAY,
    tokensPerMinute: env.GROQ_TOKENS_PER_MINUTE,
  });
  return {
    provider: client.provider,
    model: client.model,
    limits,
    agentProvider: (db, workspaceId, runId) => withQuota(client, { db, limits, workspaceId, runId }),
    compilerModel: (db, workspaceId) =>
      realCompilerModel({ client, db, limits, workspaceId, example: DEMO_SUPPORT_SPEC }),
  };
}
