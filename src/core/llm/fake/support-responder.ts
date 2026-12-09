import { z } from 'zod';
import { AppError } from '../../errors.js';
import { formatInr } from '../../money.js';
import type { LlmOutcome, NeutralRequest, NeutralToolCall } from '../types.js';
import { findCustomerPreset, type SupportPlan } from './presets.js';

/**
 * Deterministic fake responder for the support presets (SPEC §12.5). It picks the next model response
 * from the preset and the tool results so far in this run, so a preset keeps working when repeated,
 * approved or rejected, retried, or aimed at an item that was already refunded. Anything it does not
 * recognise is FAKE_SCRIPT_MISSING, never a default answer.
 */
type ToolTurn = { name: string; isError: boolean; code: string | null; body: unknown };

const orderShape = z.object({
  orderNumber: z.string(),
  status: z.string(),
  items: z.array(z.object({ orderItemId: z.string(), sku: z.string(), name: z.string() })),
});
const eligibilityShape = z.object({
  eligible: z.boolean(),
  amountPaise: z.number(),
  needsHuman: z.boolean(),
  code: z.string().nullable(),
});
const refundShape = z.object({ amountPaise: z.number(), itemName: z.string(), orderNumber: z.string() });
const errorShape = z.object({ error: z.union([z.string(), z.object({ code: z.string() })]) });

export const FAKE_MESSAGES = {
  notFound: (n: string) => `I couldn't find an order ${n} on your account. Please check the order number.`,
  refunded: (amount: number, item: string, order: string) =>
    `Done: I've refunded ${formatInr(amount)} for the ${item} on ${order} to your original payment method.`,
  alreadyRefunded: (order: string) =>
    `That item on ${order} has already been refunded, so there's nothing more to refund. The earlier refund stays in place.`,
  handedOff: 'I have passed your request to a member of our team. They will get back to you soon.',
  cannotContinue:
    "I can't complete this here right now. Please contact our support team and quote your order number.",
  status: (order: string, status: string) => `Your order ${order} is ${status}.`,
};

function missing(why: string): never {
  throw new AppError('FAKE_SCRIPT_MISSING', `Fake AI has no scripted response: ${why}.`, 500);
}

function parseTurns(req: NeutralRequest): { text: string; tools: ToolTurn[] } {
  let start = -1;
  req.turns.forEach((t, i) => {
    if (t.role === 'user') start = i;
  });
  const user = req.turns[start];
  if (!user || user.role !== 'user') missing('no customer message');
  const tools: ToolTurn[] = [];
  for (const t of req.turns.slice(start + 1)) {
    if (t.role !== 'tool') continue;
    let body: unknown;
    try {
      body = JSON.parse(t.content);
    } catch {
      missing(`unreadable result for ${t.name}`);
    }
    const err = errorShape.safeParse(body);
    const code = err.success
      ? typeof err.data.error === 'string'
        ? err.data.error
        : err.data.error.code
      : null;
    tools.push({ name: t.name, isError: t.isError, code, body });
  }
  return { text: user.text, tools };
}

let callCounter = 0;
function call(name: string, args: unknown): LlmOutcome {
  const toolCalls: NeutralToolCall[] = [{ id: `fake_${++callCounter}`, name, args }];
  return {
    outcome: 'tool_calls',
    toolCalls,
    usage: { inputTokens: 0, outputTokens: 0 },
    raw: { fake: true, toolCalls },
  };
}
function reply(text: string): LlmOutcome {
  return {
    outcome: 'final_text',
    text,
    usage: { inputTokens: 0, outputTokens: 0 },
    raw: { fake: true, text },
  };
}
const handoff = (reason: string) => call('handoff_to_human', { reason });
/** Only claim a handoff happened if the tool actually succeeded. */
const afterHandoff = (t: ToolTurn) =>
  reply(t.isError ? FAKE_MESSAGES.cannotContinue : FAKE_MESSAGES.handedOff);

function refundFlow(plan: Extract<SupportPlan, { kind: 'refund' }>, tools: ToolTurn[]): LlmOutcome {
  const last = tools.at(-1);
  if (!last) return call('get_order', { orderNumber: plan.orderNumber });
  switch (last.name) {
    case 'get_order': {
      if (last.code === 'NOT_FOUND') return reply(FAKE_MESSAGES.notFound(plan.orderNumber));
      const order = orderShape.safeParse(last.body);
      if (!order.success) return handoff('Could not read the order details.');
      const item = order.data.items.find((i) => i.sku === plan.sku);
      if (!item) return missing(`order ${plan.orderNumber} has no item ${plan.sku}`);
      return call('check_refund_eligibility', {
        orderItemId: item.orderItemId,
        quantity: plan.quantity,
        reason: plan.reason,
      });
    }
    case 'check_refund_eligibility': {
      const ev = eligibilityShape.safeParse(last.body);
      if (!ev.success) return handoff(`Eligibility check failed (${last.code ?? 'error'}).`);
      if (ev.data.eligible) {
        const args = tools.length >= 2 ? eligibilityArgs(plan, tools) : null;
        return args ? call('create_refund', args) : missing('eligibility without an order');
      }
      if (ev.data.code === 'ALREADY_REFUNDED') return reply(FAKE_MESSAGES.alreadyRefunded(plan.orderNumber));
      return handoff(`Refund not possible automatically (${ev.data.code ?? 'not eligible'}).`);
    }
    case 'create_refund': {
      if (!last.isError) {
        const r = refundShape.safeParse(last.body);
        return r.success
          ? reply(FAKE_MESSAGES.refunded(r.data.amountPaise, r.data.itemName, r.data.orderNumber))
          : missing('unreadable refund');
      }
      if (last.code === 'ALREADY_REFUNDED') return reply(FAKE_MESSAGES.alreadyRefunded(plan.orderNumber));
      // Rejected, expired, denied on recheck, or failed after retries: a person takes over.
      return handoff(`Refund not completed (${last.code ?? 'error'}).`);
    }
    case 'handoff_to_human':
      return afterHandoff(last);
    default:
      return missing(`unexpected tool ${last.name}`);
  }
}

/** The refund arguments come from the item the order lookup returned, as a real model would copy them. */
function eligibilityArgs(plan: Extract<SupportPlan, { kind: 'refund' }>, tools: ToolTurn[]) {
  const order = [...tools].reverse().find((t) => t.name === 'get_order');
  const parsed = order ? orderShape.safeParse(order.body) : null;
  const item = parsed?.success ? parsed.data.items.find((i) => i.sku === plan.sku) : undefined;
  return item ? { orderItemId: item.orderItemId, quantity: plan.quantity, reason: plan.reason } : null;
}

function lookupFlow(plan: Extract<SupportPlan, { kind: 'lookup' }>, tools: ToolTurn[]): LlmOutcome {
  const last = tools.at(-1);
  if (!last) return call('get_order', { orderNumber: plan.orderNumber });
  if (last.name === 'handoff_to_human') return afterHandoff(last);
  if (last.name !== 'get_order') return missing(`unexpected tool ${last.name}`);
  if (last.code === 'NOT_FOUND') return reply(FAKE_MESSAGES.notFound(plan.orderNumber));
  const order = orderShape.safeParse(last.body);
  return order.success
    ? reply(FAKE_MESSAGES.status(order.data.orderNumber, order.data.status))
    : handoff('Could not read the order.');
}

function handoffFlow(tools: ToolTurn[]): LlmOutcome {
  const last = tools.at(-1);
  if (!last) return handoff('The customer asked to speak to a person.');
  if (last.name === 'handoff_to_human') return afterHandoff(last);
  return missing(`unexpected tool ${last.name}`);
}

export function respondToSupport(req: NeutralRequest): LlmOutcome {
  const { text, tools } = parseTurns(req);
  const preset = findCustomerPreset(text);
  if (!preset) return missing('the customer message is not a preset');
  // A call the gateway denied for a reason the flow doesn't model (limits, invalid args) → hand off once.
  const last = tools.at(-1);
  if (last?.isError && ['LIMIT_REACHED', 'TOOL_NOT_ALLOWED', 'INVALID_ARGS'].includes(last.code ?? '')) {
    return last.name === 'handoff_to_human'
      ? reply(FAKE_MESSAGES.handedOff)
      : handoff(`Blocked by a limit (${last.code}).`);
  }
  if (preset.plan.kind === 'refund') return refundFlow(preset.plan, tools);
  if (preset.plan.kind === 'lookup') return lookupFlow(preset.plan, tools);
  return handoffFlow(tools);
}
