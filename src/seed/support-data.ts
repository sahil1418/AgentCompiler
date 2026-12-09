import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { customers, orderItems, orders, payments, refunds } from '../db/schema/index.js';

type Tx = Pick<Db, 'insert'>;

/**
 * Support-domain seed data, used by `npm run db:seed` and by every new demo workspace (SPEC §21.5).
 * Prices are INR in integer paise. Dates are relative to database time, so the refund window
 * behaves the same whenever the seed runs.
 *
 * Each order exists for a scenario the fake-AI presets and the tests rely on:
 *  ORD-1001  2 × mug set, ₹899 each, delivered 5 days ago   → small refund, no approval
 *  ORD-1002  headphones, ₹7,499, delivered 10 days ago      → above ₹5,000, needs approval
 *  ORD-1003  desk lamp, ₹1,299, delivered 120 days ago      → outside the refund window
 *  ORD-1004  bedsheet, ₹1,499, delivered 3 days ago         → already refunded (seeded refund)
 *  ORD-2001  belongs to another customer                    → must never be visible to Asha's agent
 */
export const SEED_CUSTOMERS = {
  asha: { name: 'Asha Verma', email: 'asha.verma@example.com' },
  rahul: { name: 'Rahul Mehta', email: 'rahul.mehta@example.com' },
} as const;

type ItemSeed = { sku: string; name: string; quantity: number; unitPricePaise: number; refunded?: boolean };
type OrderSeed = {
  number: string;
  customer: keyof typeof SEED_CUSTOMERS;
  deliveredDaysAgo: number;
  items: ItemSeed[];
};

export const SEED_ORDERS: OrderSeed[] = [
  {
    number: 'ORD-1001',
    customer: 'asha',
    deliveredDaysAgo: 5,
    items: [{ sku: 'MUG-SET-2', name: 'Ceramic mug set', quantity: 2, unitPricePaise: 89_900 }],
  },
  {
    number: 'ORD-1002',
    customer: 'asha',
    deliveredDaysAgo: 10,
    items: [{ sku: 'HP-NC-700', name: 'Noise-cancelling headphones', quantity: 1, unitPricePaise: 749_900 }],
  },
  {
    number: 'ORD-1003',
    customer: 'asha',
    deliveredDaysAgo: 120,
    items: [{ sku: 'LAMP-DESK', name: 'Desk lamp', quantity: 1, unitPricePaise: 129_900 }],
  },
  {
    number: 'ORD-1004',
    customer: 'asha',
    deliveredDaysAgo: 3,
    items: [
      { sku: 'SHEET-CTN', name: 'Cotton bedsheet', quantity: 1, unitPricePaise: 149_900, refunded: true },
    ],
  },
  {
    number: 'ORD-2001',
    customer: 'rahul',
    deliveredDaysAgo: 4,
    items: [{ sku: 'KETTLE-1L', name: 'Electric kettle', quantity: 1, unitPricePaise: 199_900 }],
  },
];

/** Inserts the support data into one workspace. Call inside a transaction. Returns customer IDs by key. */
export async function seedSupportData(
  tx: Tx,
  workspaceId: string,
): Promise<Record<keyof typeof SEED_CUSTOMERS, string>> {
  const customerIds = {} as Record<keyof typeof SEED_CUSTOMERS, string>;
  for (const [key, c] of Object.entries(SEED_CUSTOMERS) as [
    keyof typeof SEED_CUSTOMERS,
    (typeof SEED_CUSTOMERS)['asha'],
  ][]) {
    const [row] = await tx
      .insert(customers)
      .values({ workspaceId, name: c.name, email: c.email })
      .returning({ id: customers.id });
    // Safe: the insert above either returns exactly one row or throws.
    customerIds[key] = row!.id;
  }

  for (const o of SEED_ORDERS) {
    const days = o.deliveredDaysAgo;
    const [order] = await tx
      .insert(orders)
      .values({
        workspaceId,
        customerId: customerIds[o.customer],
        number: o.number,
        status: 'delivered',
        placedAt: sql`now() - make_interval(days => ${days + 4})`,
        deliveredAt: sql`now() - make_interval(days => ${days})`,
      })
      .returning({ id: orders.id });
    const total = o.items.reduce((sum, i) => sum + i.quantity * i.unitPricePaise, 0);
    const [payment] = await tx
      .insert(payments)
      .values({ workspaceId, orderId: order!.id, amountPaise: total })
      .returning({ id: payments.id });

    for (const i of o.items) {
      const [item] = await tx
        .insert(orderItems)
        .values({
          workspaceId,
          orderId: order!.id,
          sku: i.sku,
          name: i.name,
          quantity: i.quantity,
          unitPricePaise: i.unitPricePaise,
        })
        .returning({ id: orderItems.id });
      if (i.refunded) {
        // A refund made earlier (before the agent existed). Goes through the same triggers as any refund.
        await tx.insert(refunds).values({
          workspaceId,
          paymentId: payment!.id,
          orderId: order!.id,
          orderItemId: item!.id,
          quantity: i.quantity,
          amountPaise: i.quantity * i.unitPricePaise,
          reason: 'damaged',
          idempotencyKey: `seed:${item!.id}`,
        });
      }
    }
  }
  return customerIds;
}
