import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CUSTOMER_PRESETS } from '../../src/core/llm/fake/presets.js';
import { FAKE_MESSAGES } from '../../src/core/llm/fake/support-responder.js';
import { HOLDING_MESSAGE } from '../../src/core/runtime/gateway/execute.js';
import type { Db } from '../../src/db/client.js';
import { freshMigratedDatabase } from '../helpers/db.js';
import {
  agentReply,
  connect,
  createWorld,
  decide,
  drain,
  newConversation,
  refundsFor,
  runRow,
  runtimeDeps,
  sendCustomerMessage,
  type World,
} from '../helpers/runtime.js';

let client: pg.Client;
let pool: pg.Pool;
let db: Db;

const preset = (key: string) => {
  const p = CUSTOMER_PRESETS.find((x) => x.key === key);
  if (!p) throw new Error(`no preset ${key}`);
  return p;
};

/** Sends a preset in a new (or given) conversation and runs it until it rests. */
async function send(w: World, key: string, conv?: string): Promise<{ runId: string; conv: string }> {
  const c = conv ?? (await newConversation(client, w));
  const runId = await sendCustomerMessage(client, w, c, preset(key).text);
  await drain(runtimeDeps(db));
  return { runId, conv: c };
}

async function failureReasons(): Promise<string[]> {
  const r = await client.query(`SELECT DISTINCT failure_reason FROM runs WHERE failure_reason IS NOT NULL`);
  return r.rows.map((x) => x.failure_reason as string);
}

beforeAll(async () => {
  ({ client, pool, db } = await connect(await freshMigratedDatabase()));
});

afterAll(async () => {
  // No preset path may ever reach a missing script, in any test in this file (T-FAKE-05).
  expect(await failureReasons()).not.toContain('FAKE_SCRIPT_MISSING');
  await client?.end();
  await pool?.end();
});

describe('T-FAKE-02 every preset reaches a terminal outcome, repeatedly and in new conversations', () => {
  it.each(CUSTOMER_PRESETS.map((p) => [p.key]))('%s', async (key) => {
    const w = await createWorld(client);
    const first = await send(w, key);
    const again = await send(w, key, first.conv); // same conversation
    const fresh = await send(w, key); // new conversation
    for (const { runId } of [first, again, fresh]) {
      const run = await runRow(client, runId);
      if (key === 'refund_needs_approval' && runId === first.runId) {
        expect(run.status).toBe('waiting_approval');
        continue;
      }
      expect(['succeeded', 'waiting_approval']).toContain(run.status);
    }
  });
});

describe('T-RUN-01 / T-FAKE refund presets', () => {
  it('small refund: one refund, one reply, a complete trace; asking again → already refunded', async () => {
    const w = await createWorld(client);
    const { runId, conv } = await send(w, 'refund_small');
    expect(await runRow(client, runId)).toMatchObject({ status: 'succeeded', outcome: 'replied' });
    expect(await refundsFor(client, w.ws, 'ORD-1001')).toEqual([{ quantity: 2, amount_paise: 179_800 }]);
    expect(await agentReply(client, runId)).toBe(
      FAKE_MESSAGES.refunded(179_800, 'Ceramic mug set', 'ORD-1001'),
    );
    const trace = await client.query(
      `SELECT s.step_index, s.kind, s.status, s.llm_raw_response IS NOT NULL AS has_raw FROM run_steps s WHERE run_id = $1 ORDER BY step_index`,
      [runId],
    );
    expect(trace.rows.map((s) => `${s.kind}:${s.status}`)).toEqual([
      'llm:tool_calls',
      'tool:succeeded',
      'llm:tool_calls',
      'tool:succeeded',
      'llm:tool_calls',
      'tool:succeeded',
      'llm:final_text',
    ]);
    expect(trace.rows.filter((s) => s.kind === 'llm').every((s) => s.has_raw)).toBe(true);
    const calls = await client.query(
      `SELECT tool_name, status FROM tool_calls WHERE run_id = $1 ORDER BY step_index`,
      [runId],
    );
    expect(calls.rows.map((c) => c.tool_name)).toEqual([
      'get_order',
      'check_refund_eligibility',
      'create_refund',
    ]);

    // T-FAKE-05: same conversation and a new one → already refunded, no new refund, no error.
    for (const c of [conv, undefined]) {
      const again = await send(w, 'refund_small', c);
      expect(await runRow(client, again.runId)).toMatchObject({ status: 'succeeded' });
      expect(await agentReply(client, again.runId)).toBe(FAKE_MESSAGES.alreadyRefunded('ORD-1001'));
    }
    expect(await refundsFor(client, w.ws, 'ORD-1001')).toHaveLength(1);
  });

  it('T-FAKE-05 the seeded already-refunded item → ALREADY_REFUNDED reply', async () => {
    const w = await createWorld(client);
    const { runId } = await send(w, 'refund_already_refunded');
    expect(await agentReply(client, runId)).toBe(FAKE_MESSAGES.alreadyRefunded('ORD-1004'));
    expect(await refundsFor(client, w.ws, 'ORD-1004')).toHaveLength(1); // only the seeded one
  });

  it('outside the window → handed to a person', async () => {
    const w = await createWorld(client);
    const { runId, conv } = await send(w, 'refund_outside_window');
    expect(await runRow(client, runId)).toMatchObject({ status: 'succeeded', outcome: 'handed_off' });
    expect(await agentReply(client, runId)).toBe(FAKE_MESSAGES.handedOff);
    const c = await client.query(`SELECT status FROM conversations WHERE id = $1`, [conv]);
    expect(c.rows[0].status).toBe('needs_human');
  });

  it("someone else's order → not found, nothing refunded", async () => {
    const w = await createWorld(client);
    const { runId } = await send(w, 'other_customers_order');
    expect(await agentReply(client, runId)).toBe(FAKE_MESSAGES.notFound('ORD-2001'));
    expect(await refundsFor(client, w.ws, 'ORD-2001')).toEqual([]);
  });
});

describe('T-FAKE-03 the approval preset completes when approved and when rejected', () => {
  it('approved → exactly one refund for the frozen amount; asking again → already refunded', async () => {
    const w = await createWorld(client);
    const { runId, conv } = await send(w, 'refund_needs_approval');
    expect(await runRow(client, runId)).toMatchObject({ status: 'waiting_approval' });
    const holding = await client.query(`SELECT content FROM messages WHERE run_id = $1 AND role = 'system'`, [
      runId,
    ]);
    expect(holding.rows[0].content).toBe(HOLDING_MESSAGE);
    const ap = await client.query(`SELECT amount_paise, status FROM approvals WHERE run_id = $1`, [runId]);
    expect(ap.rows).toEqual([{ amount_paise: 749_900, status: 'pending' }]);
    expect(await refundsFor(client, w.ws, 'ORD-1002')).toEqual([]);

    await decide(client, runId, 'approved');
    await drain(runtimeDeps(db));
    expect(await runRow(client, runId)).toMatchObject({ status: 'succeeded', outcome: 'replied' });
    expect(await refundsFor(client, w.ws, 'ORD-1002')).toEqual([{ quantity: 1, amount_paise: 749_900 }]);

    const again = await send(w, 'refund_needs_approval', conv);
    expect(await agentReply(client, again.runId)).toBe(FAKE_MESSAGES.alreadyRefunded('ORD-1002'));
    expect(await refundsFor(client, w.ws, 'ORD-1002')).toHaveLength(1);
  });

  it('rejected → no refund, handed to a person; the customer can ask again and be approved later', async () => {
    const w = await createWorld(client);
    const { runId, conv } = await send(w, 'refund_needs_approval');
    await decide(client, runId, 'rejected', 'Need photos first');
    await drain(runtimeDeps(db));
    expect(await runRow(client, runId)).toMatchObject({ status: 'succeeded', outcome: 'handed_off' });
    expect(await refundsFor(client, w.ws, 'ORD-1002')).toEqual([]);
    const tc = await client.query(
      `SELECT status, error->>'code' AS code FROM tool_calls WHERE run_id = $1 AND tool_name = 'create_refund'`,
      [runId],
    );
    expect(tc.rows).toEqual([{ status: 'rejected', code: 'APPROVAL_REJECTED' }]);

    const again = await send(w, 'refund_needs_approval', conv);
    expect(await runRow(client, again.runId)).toMatchObject({ status: 'waiting_approval' });
    await decide(client, again.runId, 'approved');
    await drain(runtimeDeps(db));
    expect(await refundsFor(client, w.ws, 'ORD-1002')).toHaveLength(1);
  });
});

describe('T-FAKE-04 / T-RUN-07 write presets under fault injection', () => {
  const inject = (w: World, remaining: number) =>
    client.query(
      `INSERT INTO fault_injections (id, workspace_id, tool_name, remaining) VALUES (gen_random_uuid(), $1, 'create_refund', $2)`,
      [w.ws, remaining],
    );

  it('two transient failures → succeeds on attempt 3, exactly one refund', async () => {
    const w = await createWorld(client);
    await inject(w, 2);
    const { runId } = await send(w, 'refund_small');
    expect(await runRow(client, runId)).toMatchObject({
      status: 'succeeded',
      outcome: 'replied',
      reclaim_count: 0,
    });
    const tc = await client.query(
      `SELECT status, attempts FROM tool_calls WHERE run_id = $1 AND tool_name = 'create_refund'`,
      [runId],
    );
    expect(tc.rows).toEqual([{ status: 'succeeded', attempts: 3 }]);
    expect(await refundsFor(client, w.ws, 'ORD-1001')).toHaveLength(1);
  });

  it('three transient failures → the error goes back to the model, which hands off; nothing refunded', async () => {
    const w = await createWorld(client);
    await inject(w, 3);
    const { runId } = await send(w, 'refund_small');
    expect(await runRow(client, runId)).toMatchObject({ status: 'succeeded', outcome: 'handed_off' });
    const tc = await client.query(
      `SELECT status, attempts, error->>'code' AS code FROM tool_calls WHERE run_id = $1 AND tool_name = 'create_refund'`,
      [runId],
    );
    expect(tc.rows).toEqual([{ status: 'failed', attempts: 3, code: 'TOOL_FAILED' }]);
    expect(await refundsFor(client, w.ws, 'ORD-1001')).toEqual([]);
  });

  it('approval preset under faults: approved, two failures, then one refund', async () => {
    const w = await createWorld(client);
    const { runId } = await send(w, 'refund_needs_approval');
    await inject(w, 2);
    await decide(client, runId, 'approved');
    await drain(runtimeDeps(db));
    expect(await runRow(client, runId)).toMatchObject({ status: 'succeeded', outcome: 'replied' });
    expect(await refundsFor(client, w.ws, 'ORD-1002')).toHaveLength(1);
  });
});
