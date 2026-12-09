import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { policyFor, preview, staticCheck, type RunCounters } from '../../src/core/runtime/gateway/static.js';
import type { AgentSpec } from '../../src/core/spec/schema.js';
import { getTool } from '../../src/core/tools/registry.js';
import type { PolicyDecision, ToolContext } from '../../src/core/tools/types.js';
import { seedSupportData } from '../../src/seed/support-data.js';
import { DEMO_SUPPORT_SPEC } from '../../src/seed/support-spec.js';
import { freshMigratedDatabase } from '../helpers/db.js';
import { createAgentFixture, proposeToolCall, type AgentFixture } from '../helpers/fixtures.js';
import { expectPgError, inRolledBackTx } from '../helpers/pg.js';

let client: pg.Client;
let wsA: string;
let wsB: string;
let asha: string;
let ashaInB: string;
let fx: AgentFixture;
const items: Record<string, string> = {};
const counters: RunCounters = {
  stepCount: 0,
  toolCallCount: 0,
  activeMs: 0,
  outputTokens: 0,
  sameToolSucceeded: 0,
};

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return {
    db: drizzle(client),
    workspaceId: wsA,
    customerId: asha,
    conversationId: fx.conversationId,
    runId: fx.runId,
    toolCallId: '00000000-0000-0000-0000-000000000000',
    idempotencyKey: 'unused',
    ...over,
  };
}

/** Static checks, then the tool's handler, the way the gateway runs a read tool. */
async function runRead(
  name: string,
  args: unknown,
  c: ToolContext = ctx(),
  spec: AgentSpec = DEMO_SUPPORT_SPEC,
) {
  const checked = staticCheck(spec, { name, args }, counters);
  if (checked.kind === 'deny') return checked;
  return checked.tool.handler(c, checked.args, checked.policy);
}

/** The in-transaction recheck (rows locked), as the gateway runs it before a write. */
async function recheckLocked(args: unknown, spec: AgentSpec = DEMO_SUPPORT_SPEC): Promise<PolicyDecision> {
  const checked = staticCheck(spec, { name: 'create_refund', args }, counters);
  if (checked.kind === 'deny') return checked;
  return checked.tool.recheck!(ctx(), checked.args, checked.policy, { lock: true });
}

async function refundCount(): Promise<number> {
  const { rows } = await client.query(`SELECT count(*)::int AS n FROM refunds WHERE created_by_run_id = $1`, [
    fx.runId,
  ]);
  return rows[0].n as number;
}

beforeAll(async () => {
  client = new pg.Client({ connectionString: await freshMigratedDatabase() });
  await client.connect();
  const ws = await client.query(
    `INSERT INTO workspaces (id, name) VALUES (gen_random_uuid(), 'A'), (gen_random_uuid(), 'B') RETURNING id`,
  );
  wsA = ws.rows[0].id;
  wsB = ws.rows[1].id;
  asha = (await seedSupportData(drizzle(client), wsA)).asha;
  ashaInB = (await seedSupportData(drizzle(client), wsB)).asha;
  fx = await createAgentFixture(client, wsA, asha);
  const r = await client.query(
    `SELECT o.number, i.id FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.workspace_id = $1`,
    [wsA],
  );
  for (const row of r.rows) items[row.number] = row.id;
});

afterAll(async () => {
  await client?.end();
});

describe('get_order and list_customer_orders', () => {
  it("returns the customer's order with item ids, prices and refunded quantities", async () => {
    const res = (await runRead('get_order', { orderNumber: 'ord-1001' })) as {
      items: { quantity: number; unitPricePaise: number }[];
    };
    expect(res.items).toEqual([
      expect.objectContaining({
        orderItemId: items['ORD-1001'],
        quantity: 2,
        unitPricePaise: 89_900,
        refundedQuantity: 0,
      }),
    ]);
  });

  it("T-POL-06 another customer's order → NOT_FOUND", async () => {
    expect(await runRead('get_order', { orderNumber: 'ORD-2001' })).toEqual({ error: 'NOT_FOUND' });
  });

  it("T-POL-06 another workspace's customer → NOT_FOUND", async () => {
    expect(await runRead('get_order', { orderNumber: 'ORD-1001' }, ctx({ customerId: ashaInB }))).toEqual({
      error: 'NOT_FOUND',
    });
  });

  it("lists only the current customer's orders", async () => {
    const res = (await runRead('list_customer_orders', {})) as { orders: { orderNumber: string }[] };
    expect(res.orders.map((o) => o.orderNumber).sort()).toEqual([
      'ORD-1001',
      'ORD-1002',
      'ORD-1003',
      'ORD-1004',
    ]);
  });
});

describe('check_refund_eligibility (uses create_refund policy)', () => {
  const check = (num: string, quantity = 1, reason = 'damaged', c = ctx()) =>
    runRead('check_refund_eligibility', { orderItemId: items[num], quantity, reason }, c);

  it('small refund: eligible, amount from units × price, no approval', async () => {
    expect(await check('ORD-1001', 2)).toMatchObject({
      eligible: true,
      amountPaise: 179_800,
      needsApproval: false,
    });
  });
  it('above ₹5,000: eligible but needs approval', async () => {
    expect(await check('ORD-1002')).toMatchObject({
      eligible: true,
      amountPaise: 749_900,
      needsApproval: true,
    });
  });
  it('already refunded → ALREADY_REFUNDED', async () => {
    expect(await check('ORD-1004')).toMatchObject({ eligible: false, code: 'ALREADY_REFUNDED' });
  });
  it('outside the window → OUTSIDE_WINDOW', async () => {
    expect(await check('ORD-1003')).toMatchObject({
      eligible: false,
      code: 'OUTSIDE_WINDOW',
      needsHuman: true,
    });
  });
  it('another customer → NOT_FOUND', async () => {
    const other = await client.query(
      `SELECT i.id FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.number = 'ORD-2001' AND o.workspace_id = $1`,
      [wsA],
    );
    expect(
      await runRead('check_refund_eligibility', {
        orderItemId: other.rows[0].id,
        quantity: 1,
        reason: 'damaged',
      }),
    ).toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('create_refund: recheck on locked rows, then the handler', () => {
  it('T-POL-02 above the effective max → POLICY_DENIED, nothing written', async () => {
    const strict = structuredClone(DEMO_SUPPORT_SPEC);
    strict.tools.find((t) => t.name === 'create_refund')!.constraints!.maxAmountPaise = 500_000;
    strict.tools.find((t) => t.name === 'create_refund')!.constraints!.approvalAbovePaise = 200_000;
    await inRolledBackTx(client, async () => {
      expect(
        await recheckLocked({ orderItemId: items['ORD-1002'], quantity: 1, reason: 'damaged' }, strict),
      ).toMatchObject({ kind: 'deny', code: 'POLICY_DENIED' });
      expect(await refundCount()).toBe(0);
    });
  });

  it('T-POL-03 above the approval threshold → approval needed, nothing written', async () => {
    await inRolledBackTx(client, async () => {
      expect(
        await recheckLocked({ orderItemId: items['ORD-1002'], quantity: 1, reason: 'damaged' }),
      ).toMatchObject({ kind: 'allow', needsApproval: true, amountPaise: 749_900 });
      expect(await refundCount()).toBe(0);
    });
  });

  it('T-POL-04 a looser value stored in a spec is still held to the platform limit at runtime', async () => {
    const loose = structuredClone(DEMO_SUPPORT_SPEC); // as if inserted directly, skipping validation
    loose.tools.find((t) => t.name === 'create_refund')!.constraints!.approvalAbovePaise = 9_000_000;
    expect(policyFor(loose, getTool('create_refund')!).approvalAbovePaise).toBe(500_000);
    await inRolledBackTx(client, async () => {
      expect(
        await recheckLocked({ orderItemId: items['ORD-1002'], quantity: 1, reason: 'damaged' }, loose),
      ).toMatchObject({ needsApproval: true });
    });
  });

  it('the preview gives the same decision without locking', async () => {
    const checked = staticCheck(
      DEMO_SUPPORT_SPEC,
      { name: 'create_refund', args: { orderItemId: items['ORD-1001'], quantity: 1, reason: 'damaged' } },
      counters,
    );
    if (checked.kind === 'deny') throw new Error('unexpected denial');
    expect(await preview(ctx(), checked)).toMatchObject({
      kind: 'allow',
      needsApproval: false,
      amountPaise: 89_900,
    });
  });

  it('writes the refund with a code-computed amount; then T-POL-09 → NEEDS_HUMAN in eligibility and recheck', async () => {
    await inRolledBackTx(client, async () => {
      const args = { orderItemId: items['ORD-1001'], quantity: 1, reason: 'damaged' };
      const call = await proposeToolCall(client, wsA, fx.runId, 1, 'create_refund', args);
      const checked = staticCheck(DEMO_SUPPORT_SPEC, { name: 'create_refund', args }, counters);
      if (checked.kind === 'deny') throw new Error('unexpected denial');
      const c = ctx(call);
      expect(await checked.tool.recheck!(c, checked.args, checked.policy, { lock: true })).toMatchObject({
        kind: 'allow',
      });
      expect(await checked.tool.handler(c, checked.args, checked.policy)).toMatchObject({
        amountPaise: 89_900,
        quantity: 1,
      });
      expect(await refundCount()).toBe(1);

      // One of two units refunded: code won't guess which unit is meant.
      expect(await runRead('check_refund_eligibility', args)).toMatchObject({
        code: 'NEEDS_HUMAN',
        needsHuman: true,
      });
      expect(await recheckLocked(args)).toMatchObject({ kind: 'deny', code: 'NEEDS_HUMAN' });
    });
  });

  it('maxPerRun: a second refund in the same run is denied by the static check', () => {
    expect(
      staticCheck(
        DEMO_SUPPORT_SPEC,
        { name: 'create_refund', args: { orderItemId: items['ORD-1001'], quantity: 1, reason: 'damaged' } },
        { ...counters, sameToolSucceeded: 1 },
      ),
    ).toMatchObject({ kind: 'deny', code: 'LIMIT_REACHED' });
  });
});

describe('add_ticket_note and handoff_to_human', () => {
  it('adds a note to the conversation, once per idempotency key', async () => {
    await inRolledBackTx(client, async () => {
      const c = ctx({ idempotencyKey: 'tc:note:1' });
      await runRead('add_ticket_note', { note: 'Customer reports a cracked mug.' }, c);
      await expectPgError(() => runRead('add_ticket_note', { note: 'again' }, c), '23505');
    });
  });

  it('marks the conversation as needing a person', async () => {
    await inRolledBackTx(client, async () => {
      expect(await runRead('handoff_to_human', { reason: 'Customer asked for a person' })).toEqual({
        handedOff: true,
      });
      const { rows } = await client.query(`SELECT status FROM conversations WHERE id = $1`, [
        fx.conversationId,
      ]);
      expect(rows[0].status).toBe('needs_human');
    });
  });
});
