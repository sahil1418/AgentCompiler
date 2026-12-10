import type { QuotaLimits } from './quota.js';

/**
 * Our quota values from the provider's measured free limits (SPEC §12.4, D20): about 80% of them, so we
 * refuse cleanly before the provider cuts us off. Groq's headers give requests per DAY and tokens per
 * MINUTE; there is no per-day token header, so the day is bounded by requests (tokens get a generous
 * ceiling of 4000 per request). Per minute we count requests, sized so ~1600-token agent steps stay
 * under 80% of the tokens-per-minute limit; a provider per-minute 429 is still retried after a wait.
 */
export function quotaLimitsFrom(provider: { requestsPerDay: number; tokensPerMinute: number }): QuotaLimits {
  const dayRequests = Math.max(1, Math.floor(provider.requestsPerDay * 0.8));
  const day = (share: number) => {
    const requests = Math.max(1, Math.floor(dayRequests * share));
    return { requests, tokens: requests * 4000 };
  };
  return {
    // Groq's daily counters are not tied to a local midnight; UTC days keep ours simple and predictable.
    dayResetTz: 'UTC',
    appPerMinuteRequests: Math.max(1, Math.floor((provider.tokensPerMinute * 0.8) / 1600)),
    appPerDay: day(1),
    // A quarter of the day is kept for the owner's standard workspace (demos can't use it).
    ownerReserve: day(0.25),
    // One workspace, or one demo visitor, can use at most 40% / 30% of the day, so several reviewers fit.
    workspacePerDay: day(0.4),
    visitorPerDay: day(0.3),
  };
}
