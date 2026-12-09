import { describe, expect, it } from 'vitest';
import { effectivePolicy, strictestOf } from '../../src/core/policy/merge.js';
import { allTools, getTool, toolJsonSchema } from '../../src/core/tools/registry.js';
import { evaluateRefund, type RefundTarget } from '../../src/core/tools/support/refund-rules.js';
import type { ConstraintDef } from '../../src/core/tools/types.js';

describe('T-POL-01 strictest-of merge', () => {
  const int: ConstraintDef = {
    kind: 'int',
    stricter: 'lower',
    platform: 100,
    ifMissing: 'default',
    default: 30,
    label: 'x',
  };
  const set: ConstraintDef = {
    kind: 'set',
    stricter: 'subset',
    platform: ['a', 'b', 'c'],
    ifMissing: 'ask',
    label: 'x',
  };
  const bool: ConstraintDef = {
    kind: 'bool',
    stricter: 'true',
    platform: false,
    ifMissing: 'default',
    label: 'x',
  };

  it('int: the smaller value wins, and the default applies when the spec says nothing', () => {
    expect(strictestOf(int, 50)).toBe(50);
    expect(strictestOf(int, 500)).toBe(100); // a looser stored value is still held to the platform
    expect(strictestOf(int, undefined)).toBe(30);
  });

  it('set: the intersection wins', () => {
    expect(strictestOf(set, ['b', 'z'])).toEqual(['b']);
    expect(strictestOf(set, undefined)).toEqual(['a', 'b', 'c']);
  });

  it('bool: true wins', () => {
    expect(strictestOf(bool, true)).toBe(true);
    expect(strictestOf(bool, false)).toBe(false);
    expect(strictestOf({ ...bool, platform: true }, false)).toBe(true);
  });

  it('create_refund effective policy from the platform when the spec gives no constraints', () => {
    expect(effectivePolicy(getTool('create_refund')!, undefined)).toEqual({
      maxAmountPaise: 2_000_000,
      approvalAbovePaise: 500_000,
      windowDays: 30,
      allowedReasons: ['damaged', 'not_received', 'wrong_item'],
      maxPerRun: 1,
    });
  });
});

describe('tool argument schemas', () => {
  it('never contain workspace, customer or money-amount fields', () => {
    for (const tool of allTools()) {
      const json = JSON.stringify(toolJsonSchema(tool)).toLowerCase();
      for (const banned of ['workspace', 'customerid', 'amount', 'paise']) {
        expect(json, `${tool.name} schema mentions ${banned}`).not.toContain(banned);
      }
    }
  });
});

describe('refund rules (SPEC §8.2.1)', () => {
  const policy = effectivePolicy(getTool('create_refund')!, {
    maxAmountPaise: 1_000_000,
    approvalAbovePaise: 500_000,
  });
  const target = (over: Partial<RefundTarget> = {}): RefundTarget => ({
    orderItemId: 'i',
    orderId: 'o',
    paymentId: 'p',
    orderNumber: 'ORD-1',
    itemName: 'Mug',
    quantity: 2,
    refundedQuantity: 0,
    unitPricePaise: 89_900,
    orderStatus: 'delivered',
    daysSince: 5,
    ...over,
  });

  it('computes the amount from units × unit price', () => {
    expect(evaluateRefund(target(), 2, 'damaged', policy)).toMatchObject({
      eligible: true,
      amountPaise: 179_800,
      needsApproval: false,
    });
  });
  it('needs approval above the threshold', () => {
    expect(
      evaluateRefund(target({ unitPricePaise: 749_900, quantity: 1 }), 1, 'damaged', policy),
    ).toMatchObject({ eligible: true, needsApproval: true });
  });
  it('T-POL-02 (rule) above the effective max → POLICY_DENIED', () => {
    expect(
      evaluateRefund(target({ unitPricePaise: 1_100_000, quantity: 1 }), 1, 'damaged', policy).code,
    ).toBe('POLICY_DENIED');
  });
  it('T-POL-09 (rule) quantity 2 with one unit refunded → NEEDS_HUMAN', () => {
    expect(evaluateRefund(target({ refundedQuantity: 1 }), 1, 'damaged', policy)).toMatchObject({
      code: 'NEEDS_HUMAN',
      needsHuman: true,
    });
  });
  it('fully refunded → ALREADY_REFUNDED', () => {
    expect(evaluateRefund(target({ refundedQuantity: 2 }), 1, 'damaged', policy).code).toBe(
      'ALREADY_REFUNDED',
    );
  });
  it('outside the window, disallowed reason, too many units, not found', () => {
    expect(evaluateRefund(target({ daysSince: 31 }), 1, 'damaged', policy).code).toBe('OUTSIDE_WINDOW');
    expect(evaluateRefund(target(), 1, 'other', policy).code).toBe('POLICY_DENIED');
    expect(evaluateRefund(target(), 3, 'damaged', policy).code).toBe('QUANTITY_EXCEEDS');
    expect(evaluateRefund(null, 1, 'damaged', policy).code).toBe('NOT_FOUND');
  });
});
