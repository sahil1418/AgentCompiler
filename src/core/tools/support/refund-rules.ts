import { sql } from 'drizzle-orm';
import { policyInt, policySet } from '../../policy/merge.js';
import type { EffectivePolicy, ToolContext } from '../types.js';

export const REFUND_REASONS = ['damaged', 'not_received', 'wrong_item', 'late_delivery', 'other'] as const;
export type RefundReason = (typeof REFUND_REASONS)[number];

export type RefundTarget = {
  orderItemId: string;
  orderId: string;
  paymentId: string;
  orderNumber: string;
  itemName: string;
  quantity: number;
  refundedQuantity: number;
  unitPricePaise: number;
  orderStatus: string;
  /** Whole days since delivery (or since the order was placed, if never delivered). Database time. */
  daysSince: number;
};

/**
 * Loads the item the refund is about, scoped to the run's workspace AND customer: another customer's
 * item is NOT_FOUND, exactly as if it didn't exist (SPEC §9.4).
 *
 * With lock = true (inside the write transaction), locks the payment row and then the item row, always
 * in that order, so two refunds on the same order can't deadlock and nothing changes between this
 * check and the write (SPEC §9.5 step 7).
 */
export async function loadRefundTarget(
  ctx: ToolContext,
  orderItemId: string,
  lock: boolean,
): Promise<RefundTarget | null> {
  if (!ctx.customerId) return null;
  const found = await ctx.db.execute<{ order_id: string }>(sql`
    SELECT i.order_id FROM order_items i JOIN orders o ON o.workspace_id = i.workspace_id AND o.id = i.order_id
     WHERE i.workspace_id = ${ctx.workspaceId} AND i.id = ${orderItemId} AND o.customer_id = ${ctx.customerId}`);
  const orderId = found.rows[0]?.order_id;
  if (!orderId) return null;

  if (lock) {
    await ctx.db.execute(sql`
      SELECT id FROM payments WHERE workspace_id = ${ctx.workspaceId} AND order_id = ${orderId} FOR UPDATE`);
  }
  const rows = await ctx.db.execute<{
    order_item_id: string;
    order_id: string;
    payment_id: string;
    order_number: string;
    item_name: string;
    quantity: number;
    refunded_quantity: number;
    unit_price_paise: number;
    order_status: string;
    days_since: number;
  }>(sql`
    SELECT i.id AS order_item_id, o.id AS order_id, p.id AS payment_id, o.number AS order_number,
           i.name AS item_name, i.quantity, i.refunded_quantity, i.unit_price_paise, o.status AS order_status,
           floor(extract(epoch FROM now() - coalesce(o.delivered_at, o.placed_at)) / 86400)::int AS days_since
      FROM order_items i
      JOIN orders o ON o.workspace_id = i.workspace_id AND o.id = i.order_id
      JOIN payments p ON p.workspace_id = o.workspace_id AND p.order_id = o.id
     WHERE i.workspace_id = ${ctx.workspaceId} AND i.id = ${orderItemId}
     ${lock ? sql`FOR UPDATE OF i` : sql``}`);
  const r = rows.rows[0];
  if (!r) return null;
  return {
    orderItemId: r.order_item_id,
    orderId: r.order_id,
    paymentId: r.payment_id,
    orderNumber: r.order_number,
    itemName: r.item_name,
    quantity: r.quantity,
    refundedQuantity: r.refunded_quantity,
    unitPricePaise: r.unit_price_paise,
    orderStatus: r.order_status,
    daysSince: r.days_since,
  };
}

export type RefundEvaluation = {
  eligible: boolean;
  amountPaise: number;
  needsApproval: boolean;
  needsHuman: boolean;
  /** First blocking code, if any: NOT_FOUND, ALREADY_REFUNDED, NEEDS_HUMAN, POLICY_DENIED, … */
  code: string | null;
  reasons: string[];
};

/**
 * The refund rules of SPEC §8.2.1, shared by check_refund_eligibility and create_refund, so the agent
 * learns before proposing exactly what create_refund will decide. The amount is computed here from
 * whole units × the item's unit price; the AI never supplies money (CLAUDE.md invariant 12).
 */
export function evaluateRefund(
  t: RefundTarget | null,
  quantity: number,
  reason: RefundReason,
  policy: EffectivePolicy,
): RefundEvaluation {
  const deny = (code: string, msg: string, extra: Partial<RefundEvaluation> = {}): RefundEvaluation => ({
    eligible: false,
    amountPaise: 0,
    needsApproval: false,
    needsHuman: false,
    code,
    reasons: [msg],
    ...extra,
  });

  if (!t) return deny('NOT_FOUND', 'No such order item for this customer.');

  // Rule 3: any earlier refund on the item means code never guesses which unit is meant.
  if (t.refundedQuantity >= t.quantity) {
    return deny('ALREADY_REFUNDED', `${t.itemName} on ${t.orderNumber} has already been fully refunded.`);
  }
  if (t.refundedQuantity > 0) {
    return deny(
      'NEEDS_HUMAN',
      `${t.itemName} already has a refund; a person must handle any further refund.`,
      {
        needsHuman: true,
      },
    );
  }

  if (quantity > t.quantity) {
    return deny('QUANTITY_EXCEEDS', `Only ${t.quantity} unit(s) of ${t.itemName} were bought.`);
  }
  if (!policySet(policy, 'allowedReasons').includes(reason)) {
    return deny('POLICY_DENIED', `Refunds for reason "${reason}" are not allowed for this agent.`, {
      needsHuman: true,
    });
  }
  if (reason !== 'not_received' && t.orderStatus !== 'delivered') {
    return deny('NOT_DELIVERED', `Order ${t.orderNumber} has not been delivered yet.`);
  }
  const windowDays = policyInt(policy, 'windowDays');
  if (t.daysSince > windowDays) {
    return deny('OUTSIDE_WINDOW', `Order ${t.orderNumber} is outside the ${windowDays}-day refund window.`, {
      needsHuman: true,
    });
  }

  const amountPaise = quantity * t.unitPricePaise;
  if (amountPaise > policyInt(policy, 'maxAmountPaise')) {
    return deny('POLICY_DENIED', 'The refund amount is above the maximum this agent may refund.', {
      amountPaise,
      needsHuman: true,
    });
  }
  const needsApproval = amountPaise > policyInt(policy, 'approvalAbovePaise');
  return {
    eligible: true,
    amountPaise,
    needsApproval,
    needsHuman: false,
    code: null,
    reasons: needsApproval
      ? ['The amount is above the approval threshold, so an approver must confirm it.']
      : [],
  };
}
