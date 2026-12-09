import { describe, expect, it } from 'vitest';
import { staticCheck, type RunCounters } from '../../src/core/runtime/gateway/static.js';
import { DEMO_SUPPORT_SPEC } from '../../src/seed/support-spec.js';

const counters: RunCounters = {
  stepCount: 0,
  toolCallCount: 0,
  activeMs: 0,
  outputTokens: 0,
  sameToolSucceeded: 0,
};
const okArgs = { orderItemId: '0190a0a0-0000-7000-8000-000000000001', quantity: 1, reason: 'damaged' };

describe('gateway static checks (SPEC §9.5 steps 1–4)', () => {
  it('T-POL-05 a tool not in the spec → TOOL_NOT_ALLOWED', () => {
    const spec = structuredClone(DEMO_SUPPORT_SPEC);
    spec.tools = spec.tools.filter((t) => t.name !== 'add_ticket_note');
    expect(staticCheck(spec, { name: 'add_ticket_note', args: { note: 'x' } }, counters)).toMatchObject({
      code: 'TOOL_NOT_ALLOWED',
    });
    expect(staticCheck(spec, { name: 'send_email', args: {} }, counters)).toMatchObject({
      code: 'TOOL_NOT_ALLOWED',
    });
  });

  it('rejects invalid arguments, including a money amount or a customer the model tries to supply', () => {
    expect(
      staticCheck(
        DEMO_SUPPORT_SPEC,
        { name: 'create_refund', args: { ...okArgs, amountPaise: 1 } },
        counters,
      ),
    ).toMatchObject({ code: 'INVALID_ARGS' });
    expect(
      staticCheck(
        DEMO_SUPPORT_SPEC,
        { name: 'get_order', args: { orderNumber: 'ORD-1', customerId: 'x' } },
        counters,
      ),
    ).toMatchObject({ code: 'INVALID_ARGS' });
    expect(
      staticCheck(DEMO_SUPPORT_SPEC, { name: 'create_refund', args: { ...okArgs, quantity: 1.5 } }, counters),
    ).toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('enforces run limits (spec value, never above the platform)', () => {
    expect(
      staticCheck(
        DEMO_SUPPORT_SPEC,
        { name: 'get_order', args: { orderNumber: 'X' } },
        { ...counters, toolCallCount: 8 },
      ),
    ).toMatchObject({ code: 'LIMIT_REACHED' });
    expect(
      staticCheck(
        DEMO_SUPPORT_SPEC,
        { name: 'get_order', args: { orderNumber: 'X' } },
        { ...counters, stepCount: 12 },
      ),
    ).toMatchObject({ code: 'LIMIT_REACHED' });
    const loose = structuredClone(DEMO_SUPPORT_SPEC);
    loose.limits.maxToolCalls = 99; // as if stored without validation
    expect(
      staticCheck(
        loose,
        { name: 'get_order', args: { orderNumber: 'X' } },
        { ...counters, toolCallCount: 15 },
      ),
    ).toMatchObject({ code: 'LIMIT_REACHED' });
  });

  it('returns the parsed args and the effective policy when everything passes', () => {
    const r = staticCheck(DEMO_SUPPORT_SPEC, { name: 'create_refund', args: okArgs }, counters);
    expect(r).toMatchObject({
      kind: 'ok',
      args: okArgs,
      policy: { maxAmountPaise: 1_000_000, approvalAbovePaise: 500_000 },
    });
  });
});
