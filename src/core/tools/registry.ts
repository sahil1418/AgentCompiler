import { z } from 'zod';
import { getOrder, listCustomerOrders } from './support/orders.js';
import { checkRefundEligibility, createRefund } from './support/refunds.js';
import { addTicketNote, handoffToHuman } from './support/tickets.js';
import type { AnyTool, Domain } from './types.js';

/**
 * The single source of truth for which tools exist (SPEC §8.1): the compiler catalog, the spec
 * validator, the JSON schemas sent to the model, and the gateway all read from here.
 */
const ALL: AnyTool[] = [
  getOrder,
  listCustomerOrders,
  checkRefundEligibility,
  createRefund,
  addTicketNote,
  handoffToHuman,
];

export const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{1,63}$/;

const byName = new Map<string, AnyTool>();
for (const t of ALL) {
  if (!TOOL_NAME_PATTERN.test(t.name)) throw new Error(`invalid tool name ${t.name}`);
  if (byName.has(t.name)) throw new Error(`duplicate tool ${t.name}`);
  byName.set(t.name, t);
}

export function getTool(name: string): AnyTool | undefined {
  return byName.get(name);
}

export function toolsForDomain(domain: Exclude<Domain, 'common'>): AnyTool[] {
  return ALL.filter((t) => t.domain === domain || t.domain === 'common');
}

export function allTools(): readonly AnyTool[] {
  return ALL;
}

/** JSON schema of a tool's arguments, as sent to the model provider. */
export function toolJsonSchema(tool: AnyTool): Record<string, unknown> {
  const schema = z.toJSONSchema(tool.args, { io: 'input' }) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}
