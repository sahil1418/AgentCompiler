import type { Env } from '../../config/env.js';
import { AppError } from '../errors.js';

export type RealAiConfig = { provider: 'gemini' | 'groq'; apiKey: string };

/**
 * Returns the real AI provider settings, or throws REAL_AI_NOT_CONFIGURED.
 *
 * Called only when a real-mode action actually starts (SPEC §12.1), never at startup,
 * so the app runs without any AI key and fake mode always works.
 */
export function requireRealAiConfig(env: Env): RealAiConfig {
  const provider = env.LLM_PROVIDER;
  const apiKey =
    provider === 'gemini' ? env.GEMINI_API_KEY : provider === 'groq' ? env.GROQ_API_KEY : undefined;
  if (!provider || !apiKey) {
    throw new AppError(
      'REAL_AI_NOT_CONFIGURED',
      'Real AI is not configured on this server. Use fake AI mode, or set LLM_PROVIDER and its API key.',
      409,
    );
  }
  return { provider, apiKey };
}
