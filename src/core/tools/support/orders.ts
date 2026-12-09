import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import { defineTool, type ToolContext } from '../types.js';

const orderItem = z.object({
  orderItemId: z.string(),
  sku: z.string(),
  name: z.string(),
  quantity: z.number().int(),
  unitPricePaise: z.number().int(),
  refundedQuantity: z.number().int(),
});
const orderResult = z.object({
  orderNumber: z.string(),
  status: z.string(),
  placedAt: z.string(),
  deliveredAt: z.string().nullable(),
  items: z.array(orderItem),
  paymentPaise: z.number().int(),
  refundedPaise: z.number().int(),
});

function requireCustomer(ctx: ToolContext): string {
  if (!ctx.customerId) throw new AppError('NO_CUSTOMER', 'This run has no customer.', 400);
  return ctx.customerId;
}

/** Order lookups are always scoped to the run's workspace and customer (SPEC §9.4). */
export const getOrder = defineTool({
  name: 'get_order',
  domain: 'customer_support',
  description:
    "Look up one of the current customer's orders by its order number (for example ORD-1001). Returns the items with their orderItemId, quantity, unit price and refunded quantity, and the payment and refund totals.",
  effect: 'read',
  args: z.object({ orderNumber: z.string().trim().min(1).max(40) }).strict(),
  result: z.union([orderResult, z.object({ error: z.literal('NOT_FOUND') })]),
  constraints: {},
  retry: { maxAttempts: 3 },
  handler: async (ctx, args) => {
    const customerId = requireCustomer(ctx);
    const res = await ctx.db.execute<{
      id: string;
      number: string;
      status: string;
      placed_at: Date;
      delivered_at: Date | null;
      amount_paise: number;
      refunded_paise: number;
    }>(sql`
      SELECT o.id, o.number, o.status, o.placed_at, o.delivered_at, p.amount_paise, p.refunded_paise
        FROM orders o JOIN payments p ON p.workspace_id = o.workspace_id AND p.order_id = o.id
       WHERE o.workspace_id = ${ctx.workspaceId} AND o.customer_id = ${customerId}
         AND upper(o.number) = upper(${args.orderNumber})`);
    const o = res.rows[0];
    if (!o) return { error: 'NOT_FOUND' as const };
    const items = await ctx.db.execute<{
      id: string;
      sku: string;
      name: string;
      quantity: number;
      unit_price_paise: number;
      refunded_quantity: number;
    }>(sql`
      SELECT id, sku, name, quantity, unit_price_paise, refunded_quantity FROM order_items
       WHERE workspace_id = ${ctx.workspaceId} AND order_id = ${o.id} ORDER BY id`);
    return {
      orderNumber: o.number,
      status: o.status,
      placedAt: new Date(o.placed_at).toISOString(),
      deliveredAt: o.delivered_at ? new Date(o.delivered_at).toISOString() : null,
      items: items.rows.map((i) => ({
        orderItemId: i.id,
        sku: i.sku,
        name: i.name,
        quantity: i.quantity,
        unitPricePaise: i.unit_price_paise,
        refundedQuantity: i.refunded_quantity,
      })),
      paymentPaise: o.amount_paise,
      refundedPaise: o.refunded_paise,
    };
  },
});

export const listCustomerOrders = defineTool({
  name: 'list_customer_orders',
  domain: 'customer_support',
  description: "List the current customer's most recent orders (number, status, dates, total).",
  effect: 'read',
  args: z.object({ maxResults: z.number().int().min(1).max(20).default(10) }).strict(),
  result: z.object({
    orders: z.array(
      z.object({
        orderNumber: z.string(),
        status: z.string(),
        placedAt: z.string(),
        totalPaise: z.number().int(),
      }),
    ),
  }),
  constraints: {},
  retry: { maxAttempts: 3 },
  handler: async (ctx, args) => {
    const customerId = requireCustomer(ctx);
    const res = await ctx.db.execute<{
      number: string;
      status: string;
      placed_at: Date;
      amount_paise: number;
    }>(sql`
      SELECT o.number, o.status, o.placed_at, p.amount_paise
        FROM orders o JOIN payments p ON p.workspace_id = o.workspace_id AND p.order_id = o.id
       WHERE o.workspace_id = ${ctx.workspaceId} AND o.customer_id = ${customerId}
       ORDER BY o.placed_at DESC LIMIT ${args.maxResults}`);
    return {
      orders: res.rows.map((o) => ({
        orderNumber: o.number,
        status: o.status,
        placedAt: new Date(o.placed_at).toISOString(),
        totalPaise: o.amount_paise,
      })),
    };
  },
});
