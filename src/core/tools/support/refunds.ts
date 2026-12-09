import { z } from 'zod';
import { refunds } from '../../../db/schema/index.js';
import { formatInr } from '../../money.js';
import { defineTool, type ConstraintDef } from '../types.js';
import { evaluateRefund, loadRefundTarget, REFUND_REASONS } from './refund-rules.js';

/**
 * Refund tool arguments: an order item, a whole number of units and a reason. There is deliberately
 * no amount field: code computes the amount (CLAUDE.md invariant 12), and no workspace or customer
 * field: those come from the run (invariant 2).
 */
const refundArgs = z
  .object({
    orderItemId: z.string().uuid(),
    quantity: z.number().int().min(1).max(100),
    reason: z.enum(REFUND_REASONS),
  })
  .strict();

/** Platform constraints for create_refund (SPEC §8.2). A spec may only tighten them. */
export const REFUND_CONSTRAINTS: Record<string, ConstraintDef> = {
  maxAmountPaise: {
    kind: 'int',
    stricter: 'lower',
    platform: 2_000_000,
    ifMissing: 'ask',
    label: 'Largest refund the agent may issue',
  },
  approvalAbovePaise: {
    kind: 'int',
    stricter: 'lower',
    platform: 500_000,
    ifMissing: 'ask',
    label: 'Refunds above this amount need an approver',
  },
  windowDays: {
    kind: 'int',
    stricter: 'lower',
    platform: 90,
    ifMissing: 'default',
    default: 30,
    label: 'Refund window in days',
  },
  allowedReasons: {
    kind: 'set',
    stricter: 'subset',
    platform: REFUND_REASONS,
    ifMissing: 'default',
    default: ['damaged', 'not_received', 'wrong_item'],
    label: 'Reasons the agent may refund for',
  },
  maxPerRun: {
    kind: 'int',
    stricter: 'lower',
    platform: 1,
    ifMissing: 'default',
    default: 1,
    label: 'Refunds per run',
  },
};

export const checkRefundEligibility = defineTool({
  name: 'check_refund_eligibility',
  domain: 'customer_support',
  description:
    'Check, without changing anything, whether a refund of some units of an order item is allowed, what it would cost, and whether it needs an approver or a person. Always call this before create_refund.',
  effect: 'read',
  args: refundArgs,
  result: z.object({
    eligible: z.boolean(),
    amountPaise: z.number().int(),
    needsApproval: z.boolean(),
    needsHuman: z.boolean(),
    code: z.string().nullable(),
    reasons: z.array(z.string()),
  }),
  // Same rules as create_refund, so the gateway passes create_refund's effective policy.
  constraints: {},
  policyFrom: 'create_refund',
  retry: { maxAttempts: 3 },
  handler: async (ctx, args, policy) => {
    const target = await loadRefundTarget(ctx, args.orderItemId, false);
    return evaluateRefund(target, args.quantity, args.reason, policy);
  },
});

export const createRefund = defineTool({
  name: 'create_refund',
  domain: 'customer_support',
  description:
    'Refund a whole number of units of one order item to the original payment. The amount is calculated by the system from the unit price. Each order item can be refunded at most once.',
  effect: 'write',
  args: refundArgs,
  result: z.object({
    refundId: z.string(),
    orderNumber: z.string(),
    itemName: z.string(),
    quantity: z.number().int(),
    amountPaise: z.number().int(),
  }),
  constraints: REFUND_CONSTRAINTS,
  requires: ['get_order', 'handoff_to_human'],
  retry: { maxAttempts: 3 },
  recheck: async (ctx, args, policy, { lock }) => {
    const target = await loadRefundTarget(ctx, args.orderItemId, lock);
    const ev = evaluateRefund(target, args.quantity, args.reason, policy);
    if (!ev.eligible) return { kind: 'deny', code: ev.code ?? 'POLICY_DENIED', reason: ev.reasons.join(' ') };
    return {
      kind: 'allow',
      needsApproval: ev.needsApproval,
      amountPaise: ev.amountPaise,
      summary: `Refund ${args.quantity} × ${target!.itemName} on ${target!.orderNumber}: ${formatInr(ev.amountPaise)} (${args.reason})`,
    };
  },
  // Runs only after the gateway's in-transaction recheck allowed it, on rows that are still locked.
  handler: async (ctx, args) => {
    const target = await loadRefundTarget(ctx, args.orderItemId, true);
    if (!target) throw new Error('refund target vanished after recheck'); // impossible under the row locks
    const amountPaise = args.quantity * target.unitPricePaise;
    const [row] = await ctx.db
      .insert(refunds)
      .values({
        workspaceId: ctx.workspaceId,
        paymentId: target.paymentId,
        orderId: target.orderId,
        orderItemId: target.orderItemId,
        quantity: args.quantity,
        amountPaise,
        reason: args.reason,
        idempotencyKey: ctx.idempotencyKey,
        toolCallId: ctx.toolCallId,
        createdByRunId: ctx.runId,
      })
      .returning({ id: refunds.id });
    return {
      refundId: row!.id,
      orderNumber: target.orderNumber,
      itemName: target.itemName,
      quantity: args.quantity,
      amountPaise,
    };
  },
});
