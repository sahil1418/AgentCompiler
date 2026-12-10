import { describe, expect, it } from 'vitest';
import { quotaLimitsFrom } from '../../src/core/llm/limits-config.js';

describe('quota values from the provider limits (about 80%)', () => {
  it('100 requests a day, 8000 tokens a minute → 80 a day, 20 reserved, 4 a minute', () => {
    const l = quotaLimitsFrom({ requestsPerDay: 100, tokensPerMinute: 8000 });
    expect(l.appPerDay.requests).toBe(80);
    expect(l.ownerReserve.requests).toBe(20);
    expect(l.workspacePerDay.requests).toBe(32);
    expect(l.visitorPerDay.requests).toBe(24);
    expect(l.appPerMinuteRequests).toBe(4);
  });

  it('1000 a day scales the same way, always below the provider limit', () => {
    const l = quotaLimitsFrom({ requestsPerDay: 1000, tokensPerMinute: 8000 });
    expect(l.appPerDay.requests).toBe(800);
    expect(l.appPerDay.requests - l.ownerReserve.requests).toBe(600);
  });
});
