import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fakeProvider } from '../../src/core/llm/fake/provider.js';
import { CUSTOMER_PRESETS } from '../../src/core/llm/fake/presets.js';
import type { LlmProvider, NeutralRequest } from '../../src/core/llm/types.js';
import { advance } from '../../src/core/runtime/advance.js';
import { claimNext, LeaseLostError } from '../../src/core/runtime/lease.js';
import { createDb, type Db } from '../../src/db/client.js';
import { freshMigratedDatabase } from '../helpers/db.js';
import {
  connect,
  createWorld,
  decide,
  drain,
  newConversation,
  refundsFor,
  runRow,
  runtimeDeps,
  scriptedProvider,
  sendCustomerMessage,
  textOut,
  toolCallsOut,
} from '../helpers/runtime.js';

let url: string;
let client: pg.Client;
let pool: pg.Pool;
let db: Db;
const SMALL = CUSTOMER_PRESETS.find((p) => p.key === 'refund_small')!.text;
const APPROVAL = CUSTOMER_PRESETS.find((p) => p.key === 'refund_needs_approval')!.text;

async function itemId(ws: string, orderNumber: string): Promise<string> {
  const r = await client.query(
    `SELECT i.id FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.workspace_id = $1 AND o.number = $2`,
    [ws, orderNumber],
  );
  return r.rows[0].id as string;
}

beforeAll(async () => {
  url = await freshMigratedDatabase();
  ({ client, pool, db } = await connect(url));
});

afterAll(async () => {
  await client?.end();
  await pool?.end();
});

describe('T-RUN-02 claiming', () => {
  it('two workers claiming at once → exactly one gets the run', async () => {
    const w = await createWorld(client);
    const runId = await sendCustomerMessage(client, w, await newConversation(client, w), SMALL);
    const other = new pg.Pool({ connectionString: url, max: 2 });
    try {
      const results = await Promise.all([claimNext(db, 'w1'), claimNext(createDb(other), 'w2')]);
      const got = results.filter((r) => r?.runId === runId);
      expect(got).toHaveLength(1);
    } finally {
      await other.end();
    }
    await drain(runtimeDeps(db)); // tidy: lease expiry aside, finish it
  });
});

describe('T-RUN-03 fencing', () => {
  it('a stale lease token cannot commit a tool transaction: no refund, LEASE_LOST', async () => {
    const w = await createWorld(client);
    const runId = await sendCustomerMessage(client, w, await newConversation(client, w), SMALL);
    const stale = (await claimNext(db, 'old-worker'))!;
    // The old worker "sleeps" holding a proposed call; its lease expires and another worker reclaims.
    await client.query(`UPDATE runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [
      runId,
    ]);
    const fresh = (await claimNext(db, 'new-worker'))!;
    expect(fresh.leaseToken).toBe(stale.leaseToken + 1);
    expect((await runRow(client, runId)).reclaim_count).toBe(1);
    await expect(advanceStaleToolStep(stale)).rejects.toBeInstanceOf(LeaseLostError);
    expect(await refundsFor(client, w.ws, 'ORD-1001')).toEqual([]);
  });

  /** Directly drive the gateway as the stale worker would after its LLM step committed earlier. */
  async function advanceStaleToolStep(stale: Awaited<ReturnType<typeof claimNext>> & object) {
    await client.query(
      `INSERT INTO tool_calls (id, workspace_id, run_id, step_index, tool_name, args, idempotency_key)
       SELECT gen_random_uuid(), workspace_id, id, 0, 'create_refund',
              jsonb_build_object('orderItemId', $2::text, 'quantity', 1, 'reason', 'damaged'), 'tc:' || id || ':0'
         FROM runs WHERE id = $1`,
      [stale.runId, await itemId(stale.workspaceId, 'ORD-1001')],
    );
    // advance() returns quietly when the run's token no longer matches, so call the gateway directly.
    const { executeToolCall } = await import('../../src/core/runtime/gateway/execute.js');
    const { loadRun, loadToolCalls, loadVersionSpec } = await import('../../src/db/repos/runtime.js');
    const { agentSpecSchema } = await import('../../src/core/spec/schema.js');
    const run = (await loadRun(db, stale.workspaceId, stale.runId))!;
    const calls = await loadToolCalls(db, stale.workspaceId, stale.runId);
    const spec = agentSpecSchema.parse(await loadVersionSpec(db, stale.workspaceId, run.agentVersionId));
    return executeToolCall({ db, retryDelaysMs: [0] }, stale, { spec, run, calls }, calls[0]!);
  }
});

describe('T-RUN-06 crash loop counts only real reclaims', () => {
  it('10 normal re-queues keep reclaim_count at 0; 6 lease-expiry reclaims → CRASH_LOOP', async () => {
    const w = await createWorld(client);
    const runId = await sendCustomerMessage(client, w, await newConversation(client, w), SMALL);
    for (let i = 0; i < 10; i++) {
      expect((await claimNext(db, 'w'))?.runId).toBe(runId);
      await client.query(
        `UPDATE runs SET status = 'queued', lease_owner = NULL, lease_expires_at = NULL WHERE id = $1`,
        [runId],
      );
    }
    expect((await runRow(client, runId)).reclaim_count).toBe(0);
    await claimNext(db, 'w');
    for (let i = 0; i < 6; i++) {
      await client.query(`UPDATE runs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [
        runId,
      ]);
      await claimNext(db, 'w');
    }
    expect(await runRow(client, runId)).toMatchObject({
      status: 'failed',
      failure_reason: 'CRASH_LOOP',
      reclaim_count: 6,
    });
  });
});

describe('T-RUN-08 / T-POL-07 denials', () => {
  it('a policy denial is not retried and goes back to the model as an error', async () => {
    const w = await createWorld(client);
    const args = { orderItemId: await itemId(w.ws, 'ORD-1003'), quantity: 1, reason: 'damaged' }; // outside the window
    const s = scriptedProvider([
      toolCallsOut({ name: 'create_refund', args }),
      textOut('Sorry, I cannot refund that.'),
    ]);
    const runId = await sendCustomerMessage(client, w, await newConversation(client, w), SMALL);
    await drain(runtimeDeps(db, s.provider));
    const tc = await client.query(
      `SELECT status, attempts, error->>'code' AS code FROM tool_calls WHERE run_id = $1`,
      [runId],
    );
    expect(tc.rows).toEqual([{ status: 'denied', attempts: 0, code: 'OUTSIDE_WINDOW' }]);
    const toolTurn = s.requests[1]!.turns.at(-1);
    expect(toolTurn).toMatchObject({ role: 'tool', isError: true });
    expect(await runRow(client, runId)).toMatchObject({ status: 'succeeded', reclaim_count: 0 });
  });

  it('three consecutive denials → the run fails with LIMIT_DENIALS', async () => {
    const w = await createWorld(client);
    const s = scriptedProvider(() => toolCallsOut({ name: 'send_email', args: {} }));
    const runId = await sendCustomerMessage(client, w, await newConversation(client, w), SMALL);
    await drain(runtimeDeps(db, s.provider));
    expect(await runRow(client, runId)).toMatchObject({ status: 'failed', failure_reason: 'LIMIT_DENIALS' });
    expect(s.requests).toHaveLength(3);
  });
});

describe('T-RUN-11 one tool call per step', () => {
  it('three calls in one response → only the first runs; two skipped results are sent back', async () => {
    const w = await createWorld(client);
    const s = scriptedProvider([
      toolCallsOut(
        { name: 'get_order', args: { orderNumber: 'ORD-1001' } },
        { name: 'get_order', args: { orderNumber: 'ORD-1002' } },
        { name: 'handoff_to_human', args: { reason: 'x' } },
      ),
      textOut('Here is your order.'),
    ]);
    const runId = await sendCustomerMessage(client, w, await newConversation(client, w), SMALL);
    await drain(runtimeDeps(db, s.provider));
    const tc = await client.query(
      `SELECT call_index, status FROM tool_calls WHERE run_id = $1 ORDER BY call_index`,
      [runId],
    );
    expect(tc.rows).toEqual([
      { call_index: 0, status: 'succeeded' },
      { call_index: 1, status: 'skipped' },
      { call_index: 2, status: 'skipped' },
    ]);
    const toolTurns = s.requests[1]!.turns.filter((t) => t.role === 'tool');
    expect(toolTurns).toHaveLength(3);
    expect(
      toolTurns
        .slice(1)
        .every((t) => t.role === 'tool' && t.isError && t.content.includes('only one tool call per step')),
    ).toBe(true);
    const conv = await client.query(
      `SELECT c.status FROM conversations c JOIN runs r ON r.conversation_id = c.id WHERE r.id = $1`,
      [runId],
    );
    expect(conv.rows[0].status).toBe('open'); // the skipped handoff never ran
  });
});

describe('T-RUN-10 replay', () => {
  it('after a pause, model turns are rebuilt from the stored raw responses, verbatim', async () => {
    const w = await createWorld(client);
    const seen: NeutralRequest[] = [];
    const recording: LlmProvider = {
      ...fakeProvider,
      generate: async (req, o) => (seen.push(structuredClone(req)), fakeProvider.generate(req, o)),
    };
    const runId = await sendCustomerMessage(client, w, await newConversation(client, w), APPROVAL);
    await drain(runtimeDeps(db, recording)); // pauses for approval after 3 model turns
    await decide(client, runId, 'approved');
    await drain(runtimeDeps(db, recording));
    const stored = await client.query(
      `SELECT llm_raw_response FROM run_steps WHERE run_id = $1 AND kind = 'llm' ORDER BY step_index`,
      [runId],
    );
    const resumed = seen.at(-1)!; // the request after the approval
    const replayed = resumed.turns
      .filter((t) => t.role === 'assistant')
      .map((t) => (t.role === 'assistant' ? t.raw : null));
    expect(replayed).toEqual(stored.rows.slice(0, replayed.length).map((r) => r.llm_raw_response));
    expect(replayed).toHaveLength(3);
  });
});

describe('T-POL-08 race between preview and write', () => {
  it('an item refunded by a concurrent transaction is caught by the locked recheck: nothing written', async () => {
    const w = await createWorld(client);
    const item = await itemId(w.ws, 'ORD-1001');
    const s = scriptedProvider([
      toolCallsOut({ name: 'create_refund', args: { orderItemId: item, quantity: 2, reason: 'damaged' } }),
      textOut('ok'),
    ]);
    const runId = await sendCustomerMessage(client, w, await newConversation(client, w), SMALL);
    const lease = (await claimNext(db, 'w'))!;

    // Another transaction refunds the item and holds its locks while our run's tool step starts.
    const other = new pg.Client({ connectionString: url });
    await other.connect();
    await other.query('BEGIN');
    await other.query(
      `INSERT INTO refunds (id, workspace_id, payment_id, order_id, order_item_id, quantity, amount_paise, reason, idempotency_key)
       SELECT gen_random_uuid(), i.workspace_id, p.id, o.id, i.id, 2, 179800, 'damaged', 'manual:race'
         FROM order_items i JOIN orders o ON o.id = i.order_id JOIN payments p ON p.order_id = o.id WHERE i.id = $1`,
      [item],
    );
    let settled = false;
    const running = advance(runtimeDeps(db, s.provider), lease).finally(() => (settled = true));
    await new Promise((r) => setTimeout(r, 500));
    // Still blocked: the preview (which cannot see the uncommitted refund) allowed it, and the
    // write transaction is waiting for the row locks held by the other transaction.
    expect(settled).toBe(false);
    await other.query('COMMIT');
    await other.end();
    await running;

    const tc = await client.query(`SELECT status, error->>'code' AS code FROM tool_calls WHERE run_id = $1`, [
      runId,
    ]);
    expect(tc.rows).toEqual([{ status: 'denied', code: 'ALREADY_REFUNDED' }]);
    const r = await client.query(`SELECT count(*)::int AS n FROM refunds WHERE order_item_id = $1`, [item]);
    expect(r.rows[0].n).toBe(1); // only the concurrent one
  });
});

describe('D28 a DB constraint firing inside a tool is permanent', () => {
  it('rolls back, is recorded once in a fenced transaction, audited, logged, returned to the model, never retried', async () => {
    const w = await createWorld(client);
    const conv = await newConversation(client, w);
    const s = scriptedProvider([
      toolCallsOut({ name: 'add_ticket_note', args: { note: 'Second note' } }),
      textOut('Noted.'),
    ]);
    const runId = await sendCustomerMessage(client, w, conv, SMALL);
    // A note already holds this run's step-0 idempotency key, so the tool's insert violates the unique.
    await client.query(
      `INSERT INTO ticket_notes (id, workspace_id, conversation_id, body, idempotency_key) VALUES (gen_random_uuid(), $1, $2, 'First note', $3)`,
      [w.ws, conv, `tc:${runId}:0`],
    );
    const warnings: object[] = [];
    await drain({ ...runtimeDeps(db, s.provider), log: { warn: (o) => warnings.push(o) } });

    const tc = await client.query(
      `SELECT status, attempts, error->>'code' AS code, id FROM tool_calls WHERE run_id = $1`,
      [runId],
    );
    expect(tc.rows[0]).toMatchObject({
      status: 'failed',
      attempts: 1,
      code: 'DB_ticket_notes_idempotency_key_unique',
    });
    const notes = await client.query(`SELECT body FROM ticket_notes WHERE conversation_id = $1`, [conv]);
    expect(notes.rows).toEqual([{ body: 'First note' }]); // the failed insert left nothing behind
    const audit = await client.query(
      `SELECT action, details->>'sqlState' AS state FROM audit_log WHERE target_id = $1`,
      [tc.rows[0].id],
    );
    expect(audit.rows).toEqual([{ action: 'tool_failed_permanently', state: '23505' }]);
    expect(warnings).toEqual([
      expect.objectContaining({ runId, toolName: 'add_ticket_note', sqlState: '23505' }),
    ]);
    expect(s.requests[1]!.turns.at(-1)).toMatchObject({ role: 'tool', isError: true });
    expect(await runRow(client, runId)).toMatchObject({ status: 'succeeded', reclaim_count: 0 });
  });
});
