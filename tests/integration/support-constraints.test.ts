import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { seedSupportData } from '../../src/seed/support-data.js';
import { freshMigratedDatabase } from '../helpers/db.js';
import { expectPgError, inRolledBackTx } from '../helpers/pg.js';

let client: pg.Client;
let wsA: string;
let wsB: string;

type Item = { itemId: string; orderId: string; paymentId: string; quantity: number; price: number };

async function item(ws: string, orderNumber: string): Promise<Item> {
  const { rows } = await client.query(
    `SELECT i.id AS "itemId", o.id AS "orderId", p.id AS "paymentId", i.quantity, i.unit_price_paise AS price
       FROM order_items i JOIN orders o ON o.id = i.order_id JOIN payments p ON p.order_id = o.id
      WHERE o.workspace_id = $1 AND o.number = $2`,
    [ws, orderNumber],
  );
  return rows[0] as Item;
}

let keySeq = 0;
function insertRefund(ws: string, it: Item, quantity: number, amount = quantity * it.price) {
  return client.query(
    `INSERT INTO refunds (id, workspace_id, payment_id, order_id, order_item_id, quantity, amount_paise, reason, idempotency_key)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 'damaged', $7)`,
    [ws, it.paymentId, it.orderId, it.itemId, quantity, amount, `test:${++keySeq}`],
  );
}

beforeAll(async () => {
  client = new pg.Client({ connectionString: await freshMigratedDatabase() });
  await client.connect();
  const db = drizzle(client);
  const { rows } = await client.query(
    `INSERT INTO workspaces (id, name) VALUES (gen_random_uuid(), 'A'), (gen_random_uuid(), 'B') RETURNING id`,
  );
  wsA = rows[0].id;
  wsB = rows[1].id;
  await seedSupportData(db, wsA);
  await seedSupportData(db, wsB);
});

afterAll(async () => {
  await client?.end();
});

describe('refund triggers keep totals in step', () => {
  it('a refund raises refunded_quantity and the payment total, and sets the payment status', async () => {
    await inRolledBackTx(client, async () => {
      const mug = await item(wsA, 'ORD-1001');
      await insertRefund(wsA, mug, 1);
      const { rows } = await client.query(
        `SELECT i.refunded_quantity, p.refunded_paise, p.status FROM order_items i
           JOIN payments p ON p.order_id = i.order_id WHERE i.id = $1`,
        [mug.itemId],
      );
      expect(rows[0]).toEqual({ refunded_quantity: 1, refunded_paise: 89_900, status: 'partially_refunded' });
    });
  });

  it('the seeded refund on ORD-1004 marked the item and payment fully refunded', async () => {
    const sheet = await item(wsA, 'ORD-1004');
    const { rows } = await client.query(
      `SELECT i.refunded_quantity, p.status FROM order_items i JOIN payments p ON p.order_id = i.order_id WHERE i.id = $1`,
      [sheet.itemId],
    );
    expect(rows[0]).toEqual({ refunded_quantity: 1, status: 'refunded' });
  });
});

describe('T-DB-01 at most one refund per order item, across runs', () => {
  it('rejects a second refund for the same item even with a different idempotency key', async () => {
    await inRolledBackTx(client, async () => {
      const mug = await item(wsA, 'ORD-1001');
      await insertRefund(wsA, mug, 1);
      await expectPgError(() => insertRefund(wsA, mug, 1), '23505', 'refunds_one_per_order_item');
    });
  });
});

describe('T-DB-02 refunds can never exceed units bought or use a made-up amount', () => {
  it('rejects a quantity above the units bought (CHECK on order_items)', async () => {
    await inRolledBackTx(client, async () => {
      const mug = await item(wsA, 'ORD-1001'); // quantity 2
      await expectPgError(() => insertRefund(wsA, mug, 3), '23514', 'order_items_refunded_within_quantity');
    });
  });

  it('rejects an amount that is not quantity × unit price (trigger)', async () => {
    await inRolledBackTx(client, async () => {
      const mug = await item(wsA, 'ORD-1001');
      await expectPgError(() => insertRefund(wsA, mug, 1, 89_901), '23514', 'refunds_amount_matches_units');
    });
  });

  it('rejects a refund whose item and payment are from different orders (trigger)', async () => {
    await inRolledBackTx(client, async () => {
      const mug = await item(wsA, 'ORD-1001');
      const lamp = await item(wsA, 'ORD-1003');
      await expectPgError(
        () => insertRefund(wsA, { ...mug, paymentId: lamp.paymentId }, 1),
        '23514',
        'refunds_same_order',
      );
    });
  });

  it('never lets a refund row be changed afterwards', async () => {
    await inRolledBackTx(client, async () => {
      // 23001 = restrict_violation, raised by the reject_change() trigger.
      await expectPgError(() => client.query(`UPDATE refunds SET amount_paise = 1`), '23001');
    });
  });
});

describe('T-DB-03 (audit part) audit entries cannot change', () => {
  it('rejects UPDATE, DELETE and TRUNCATE on audit_log, even for the owner role', async () => {
    await client.query(`INSERT INTO audit_log (actor_type, action) VALUES ('system', 'test_entry')`);
    for (const sql of [
      'UPDATE audit_log SET action = $$x$$',
      'DELETE FROM audit_log',
      'TRUNCATE audit_log',
    ]) {
      await inRolledBackTx(client, () => expectPgError(() => client.query(sql), '23001'));
    }
  });

  it('denies app_user any UPDATE or DELETE grant on audit_log and refunds', async () => {
    for (const sql of [
      'UPDATE audit_log SET action = $$x$$',
      'DELETE FROM audit_log',
      'UPDATE refunds SET reason = $$other$$',
      'DELETE FROM refunds',
    ]) {
      await inRolledBackTx(client, async () => {
        await client.query('SET LOCAL ROLE app_user');
        await expectPgError(() => client.query(sql), '42501');
      });
    }
  });
});

describe('T-DB-04 no cross-workspace references', () => {
  it('rejects a refund in workspace A that points at an order item in workspace B', async () => {
    const otherWsMug = await item(wsB, 'ORD-1001');
    // First line: the BEFORE INSERT trigger finds no such item in workspace A.
    await inRolledBackTx(client, () =>
      expectPgError(() => insertRefund(wsA, otherWsMug, 1), '23514', 'refunds_same_order'),
    );
    // Last line: even if that trigger had a bug, the composite foreign key alone still rejects it.
    await inRolledBackTx(client, async () => {
      await client.query('ALTER TABLE refunds DISABLE TRIGGER refunds_check_before_insert');
      await expectPgError(() => insertRefund(wsA, otherWsMug, 1), '23503');
    });
  });

  it('rejects an order in workspace A for a customer in workspace B', async () => {
    await inRolledBackTx(client, async () => {
      const { rows } = await client.query(`SELECT id FROM customers WHERE workspace_id = $1 LIMIT 1`, [wsB]);
      await expectPgError(
        () =>
          client.query(
            `INSERT INTO orders (id, workspace_id, customer_id, number, status, placed_at)
             VALUES (gen_random_uuid(), $1, $2, 'X-1', 'placed', now())`,
            [wsA, rows[0].id],
          ),
        '23503',
        'orders_customer_fk',
      );
    });
  });
});

describe('T-DB-06 demo isolation', () => {
  async function makeDemo(): Promise<{ demoWs: string; demoUser: string }> {
    const { rows } = await client.query(
      `INSERT INTO workspaces (id, name, kind, expires_at) VALUES (gen_random_uuid(), 'Demo', 'demo', now() + interval '1 day') RETURNING id`,
    );
    const demoWs = rows[0].id as string;
    const u = await client.query(
      `INSERT INTO users (id, email, name, demo_workspace_id) VALUES (gen_random_uuid(), $1, 'Demo Builder', $2) RETURNING id`,
      [`builder+${demoWs}@demo.invalid`, demoWs],
    );
    return { demoWs, demoUser: u.rows[0].id };
  }

  it('lets a demo user join its own demo workspace', async () => {
    await inRolledBackTx(client, async () => {
      const { demoWs, demoUser } = await makeDemo();
      await client.query(`INSERT INTO memberships VALUES ($1, $2, 'builder')`, [demoWs, demoUser]);
    });
  });

  it('rejects a demo user added to another workspace', async () => {
    await inRolledBackTx(client, async () => {
      const { demoUser } = await makeDemo();
      await expectPgError(
        () => client.query(`INSERT INTO memberships VALUES ($1, $2, 'builder')`, [wsA, demoUser]),
        '23514',
        'memberships_demo_isolation',
      );
    });
  });

  it('rejects a normal user added to a demo workspace', async () => {
    await inRolledBackTx(client, async () => {
      const { demoWs } = await makeDemo();
      const u = await client.query(
        `INSERT INTO users (id, email, name, password_hash) VALUES (gen_random_uuid(), 'real@example.com', 'Real', 'scrypt$x') RETURNING id`,
      );
      await expectPgError(
        () => client.query(`INSERT INTO memberships VALUES ($1, $2, 'admin')`, [demoWs, u.rows[0].id]),
        '23514',
        'memberships_demo_isolation',
      );
    });
  });

  it('requires demo users to have no password and normal users to have one (users CHECK)', async () => {
    await inRolledBackTx(client, async () => {
      await expectPgError(
        () =>
          client.query(
            `INSERT INTO users (id, email, name) VALUES (gen_random_uuid(), 'nopw@example.com', 'X')`,
          ),
        '23514',
        'users_demo_xor_password',
      );
    });
  });

  it('deleting a demo workspace removes all its data, including refunds (cleanup works)', async () => {
    await inRolledBackTx(client, async () => {
      const { demoWs } = await makeDemo();
      await seedSupportData(drizzle(client), demoWs);
      await client.query(`DELETE FROM workspaces WHERE id = $1`, [demoWs]);
      const { rows } = await client.query(`SELECT count(*)::int AS n FROM refunds WHERE workspace_id = $1`, [
        demoWs,
      ]);
      expect(rows[0].n).toBe(0);
    });
  });
});
