import { sql } from 'drizzle-orm';
import { check, foreignKey, integer, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '../../core/ids.js';
import { workspaces } from './identity.js';

/*
 * Customer support domain (SPEC §16.4). Money is integer paise (INR).
 *
 * Every table carries workspace_id, and references between them are COMPOSITE foreign keys
 * (workspace_id, id): the database itself rejects, say, a refund in workspace A pointing at an
 * order in workspace B (SPEC §9.4, D5). Each referenced table therefore has UNIQUE (workspace_id, id).
 */

const workspaceId = () =>
  uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' });
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const customers = pgTable(
  'customers',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    email: text('email').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('customers_ws_id').on(t.workspaceId, t.id),
    unique('customers_ws_email').on(t.workspaceId, t.email),
  ],
);

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    customerId: uuid('customer_id').notNull(),
    number: text('number').notNull(),
    status: text('status').notNull(),
    placedAt: timestamp('placed_at', { withTimezone: true }).notNull(),
    deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  },
  (t) => [
    unique('orders_ws_id').on(t.workspaceId, t.id),
    unique('orders_ws_number').on(t.workspaceId, t.number),
    foreignKey({
      name: 'orders_customer_fk',
      columns: [t.workspaceId, t.customerId],
      foreignColumns: [customers.workspaceId, customers.id],
    }).onDelete('cascade'),
    check('orders_status_check', sql`${t.status} IN ('placed', 'shipped', 'delivered', 'cancelled')`),
  ],
);

export const orderItems = pgTable(
  'order_items',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    orderId: uuid('order_id').notNull(),
    sku: text('sku').notNull(),
    name: text('name').notNull(),
    quantity: integer('quantity').notNull(),
    unitPricePaise: integer('unit_price_paise').notNull(),
    // Maintained only by the trigger on refunds. The CHECK is what makes over-refunding impossible.
    refundedQuantity: integer('refunded_quantity').notNull().default(0),
  },
  (t) => [
    unique('order_items_ws_id').on(t.workspaceId, t.id),
    foreignKey({
      name: 'order_items_order_fk',
      columns: [t.workspaceId, t.orderId],
      foreignColumns: [orders.workspaceId, orders.id],
    }).onDelete('cascade'),
    check('order_items_quantity_positive', sql`${t.quantity} > 0`),
    check('order_items_price_positive', sql`${t.unitPricePaise} > 0`),
    check(
      'order_items_refunded_within_quantity',
      sql`${t.refundedQuantity} >= 0 AND ${t.refundedQuantity} <= ${t.quantity}`,
    ),
  ],
);

export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    orderId: uuid('order_id').notNull().unique(), // one payment per order in this project
    amountPaise: integer('amount_paise').notNull(),
    refundedPaise: integer('refunded_paise').notNull().default(0),
    status: text('status').notNull().default('captured'),
  },
  (t) => [
    unique('payments_ws_id').on(t.workspaceId, t.id),
    foreignKey({
      name: 'payments_order_fk',
      columns: [t.workspaceId, t.orderId],
      foreignColumns: [orders.workspaceId, orders.id],
    }).onDelete('cascade'),
    check('payments_amount_positive', sql`${t.amountPaise} > 0`),
    check(
      'payments_refunded_within_amount',
      sql`${t.refundedPaise} >= 0 AND ${t.refundedPaise} <= ${t.amountPaise}`,
    ),
    check('payments_status_check', sql`${t.status} IN ('captured', 'partially_refunded', 'refunded')`),
  ],
);

/**
 * Refunds (SPEC §8.2.1). Key guarantees, all enforced by the database:
 *  - UNIQUE (order_item_id): the agent can refund an order item at most once, across ALL runs.
 *  - idempotency_key UNIQUE: a retry inside one run can't create a second row.
 *  - BEFORE INSERT trigger: item, payment and order belong together, and amount = quantity × unit price.
 *  - BEFORE UPDATE trigger: a refund row never changes after it is written. (Deletes happen only when a
 *    whole demo or sandbox workspace is cleaned up, by cascade.)
 *  - AFTER INSERT trigger: bumps order_items.refunded_quantity and payments.refunded_paise, whose
 *    CHECKs reject any over-refund in the same transaction.
 * tool_call_id gets its foreign key when tool_calls exists (phase 5).
 */
export const refunds = pgTable(
  'refunds',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    paymentId: uuid('payment_id').notNull(),
    orderId: uuid('order_id').notNull(),
    orderItemId: uuid('order_item_id').notNull().unique('refunds_one_per_order_item'),
    quantity: integer('quantity').notNull(),
    amountPaise: integer('amount_paise').notNull(),
    reason: text('reason').notNull(),
    idempotencyKey: text('idempotency_key').notNull().unique(),
    toolCallId: uuid('tool_call_id').unique(),
    createdByRunId: uuid('created_by_run_id'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'refunds_payment_fk',
      columns: [t.workspaceId, t.paymentId],
      foreignColumns: [payments.workspaceId, payments.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'refunds_order_fk',
      columns: [t.workspaceId, t.orderId],
      foreignColumns: [orders.workspaceId, orders.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'refunds_order_item_fk',
      columns: [t.workspaceId, t.orderItemId],
      foreignColumns: [orderItems.workspaceId, orderItems.id],
    }).onDelete('cascade'),
    check('refunds_quantity_positive', sql`${t.quantity} > 0`),
    check('refunds_amount_positive', sql`${t.amountPaise} > 0`),
    check(
      'refunds_reason_check',
      sql`${t.reason} IN ('damaged', 'not_received', 'wrong_item', 'late_delivery', 'other')`,
    ),
  ],
);
