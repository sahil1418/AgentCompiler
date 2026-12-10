/**
 * Platform policy (SPEC §9.3). Code, versioned. Agent specs can only be stricter.
 * Raise PLATFORM_POLICY_VERSION whenever a value here or a tool's platform constraint changes;
 * each agent version stores the value it was validated against.
 */
export const PLATFORM_POLICY_VERSION = 1;

export const PLATFORM_LIMITS = {
  maxSteps: 20,
  maxToolCalls: 15,
  maxRunSeconds: 300,
  maxOutputTokensPerRun: 20_000,
  consecutiveDenials: 3,
  approvalExpiryHours: 24,
  crashLoopReclaims: 5,
  toolRetryAttempts: 3,
} as const;

/** Spec `limits` keys and their platform maximum. */
export const SPEC_LIMIT_MAX = {
  maxSteps: PLATFORM_LIMITS.maxSteps,
  maxToolCalls: PLATFORM_LIMITS.maxToolCalls,
  maxRunSeconds: PLATFORM_LIMITS.maxRunSeconds,
} as const;

/**
 * Models a spec may name (SPEC §6.3). A spec's model is pinned per version. The first entry is the
 * default for new specs: Groq's gpt-oss-120b, confirmed by the phase 3 smoke test (D32). Gemini stays
 * so versions saved before phase 3 still validate.
 */
export const MODEL_ALLOWLIST: ReadonlyArray<{ provider: 'gemini' | 'groq'; id: string }> = [
  { provider: 'groq', id: 'openai/gpt-oss-120b' },
  { provider: 'gemini', id: 'gemini-2.5-flash' },
];

export const DEFAULT_MODEL = MODEL_ALLOWLIST[0]!; // the list is a non-empty constant
