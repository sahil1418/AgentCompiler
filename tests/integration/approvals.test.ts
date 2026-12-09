import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CUSTOMER_PRESETS } from '../../src/core/llm/fake/presets.js';
import { advance } from '../../src/core/runtime/advance.js';
import { claimNext } from '../../src/core/runtime/lease.js';
import { specHash } from '../../src/core/spec/canonical.js';
import { createDb, createPool, type Db } from '../../src/db/client.js';
import { runStandardSeed } from '../../src/seed/standard.js';
import { DEMO_SUPPORT_SPEC } from '../../src/seed/support-spec.js';
import { buildApp } from '../../src/server/app.js';
import { freshMigratedDatabase } from '../helpers/db.js';
import { drain, runtimeDeps } from '../helpers/runtime.js';

// Test-only accounts for the local/CI test database (never a real password).
const OWNER = { email: 'owner@example.test', password: 'owner-test-password-1' };
const APPROVER = { email: 'approver@example.test', password: 'approver-test-password-1' };
const text = (key: string) => CUSTOMER_PRESETS.find((p) => p.key === key)!.text;

let pool: pg.Pool;
let db: Db;
let app: FastifyInstance;
let ws: string;
let agentId: string;
let asha: string;
let owner: string;
let approver: string;

async function login(creds: { email: string; password: string }): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: creds });
  expect(res.statusCode).toBe(200);
  return String(res.headers['set-cookie']).split(';')[0]!;
}
const post = (url: string, cookie: string, payload: object = {}) =>
  app.inject({ method: 'POST', url, headers: { cookie }, payload });
const get = (url: string, cookie: string) => app.inject({ method: 'GET', url, headers: { cookie } });

/** Starts a fake-mode conversation with a preset, runs it until it rests, returns its approval if any. */
async function startRun(cookie: string, key: string): Promise<{ runId: string; approvalId: string | null }> {
  const conv = (
    await post(`/api/ws/${ws}/conversations`, cookie, { agentId, customerId: asha, llmMode: 'fake' })
  ).json().conversationId as string;
  const runId = (
    await post(`/api/ws/${ws}/conversations/${conv}/messages`, cookie, { content: text(key) })
  ).json().runId as string;
  await drain(runtimeDeps(db));
  const a = await pool.query(`SELECT id FROM approvals WHERE run_id = $1`, [runId]);
  return { runId, approvalId: (a.rows[0]?.id as string | undefined) ?? null };
}

async function refundCount(orderNumber: string): Promise<number> {
  const r = await pool.query(
    `SELECT count(*)::int AS n FROM refunds r JOIN orders o ON o.id = r.order_id WHERE r.workspace_id = $1 AND o.number = $2`,
    [ws, orderNumber],
  );
  return r.rows[0].n as number;
}

/**
 * ORD-1002 can be refunded only once (refunds are immutable), so each test renames the previous copy
 * and gets a brand-new, unrefunded headphones order with the same number.
 */
async function freshHeadphonesOrder(): Promise<void> {
  await pool.query(
    `UPDATE orders SET number = number || '-old-' || substr(md5(random()::text), 1, 6) WHERE workspace_id = $1 AND number = 'ORD-1002'`,
    [ws],
  );
  const o = await pool.query(
    `INSERT INTO orders (id, workspace_id, customer_id, number, status, placed_at, delivered_at)
     VALUES (gen_random_uuid(), $1, $2, 'ORD-1002', 'delivered', now() - interval '14 days', now() - interval '10 days') RETURNING id`,
    [ws, asha],
  );
  await pool.query(
    `INSERT INTO payments (id, workspace_id, order_id, amount_paise) VALUES (gen_random_uuid(), $1, $2, 749900)`,
    [ws, o.rows[0].id],
  );
  await pool.query(
    `INSERT INTO order_items (id, workspace_id, order_id, sku, name, quantity, unit_price_paise)
     VALUES (gen_random_uuid(), $1, $2, 'HP-NC-700', 'Noise-cancelling headphones', 1, 749900)`,
    [ws, o.rows[0].id],
  );
}

beforeAll(async () => {
  pool = createPool(await freshMigratedDatabase());
  db = createDb(pool);
  ({ workspaceId: ws } = await runStandardSeed(db, {
    workspaceName: 'Test',
    owner: OWNER,
    approver: APPROVER,
  }));
  // The approver may also start runs in these tests (builder role), to check separation of duties.
  await pool.query(
    `INSERT INTO memberships (workspace_id, user_id, role) SELECT $1, id, 'builder' FROM users WHERE email = $2`,
    [ws, APPROVER.email],
  );
  const a = await pool.query(
    `INSERT INTO agents (id, workspace_id, name, domain) VALUES (gen_random_uuid(), $1, 'Refunds', 'customer_support') RETURNING id`,
    [ws],
  );
  agentId = a.rows[0].id;
  const v = await pool.query(
    `INSERT INTO agent_versions (id, workspace_id, agent_id, version_number, spec, spec_hash, platform_policy_version, source)
     VALUES (gen_random_uuid(), $1, $2, 1, $3, $4, 1, 'manual') RETURNING id`,
    [ws, agentId, JSON.stringify(DEMO_SUPPORT_SPEC), specHash(DEMO_SUPPORT_SPEC)],
  );
  await pool.query(`UPDATE agents SET active_version_id = $1 WHERE id = $2`, [v.rows[0].id, agentId]);
  asha = (
    await pool.query(
      `SELECT id FROM customers WHERE workspace_id = $1 AND email = 'asha.verma@example.com'`,
      [ws],
    )
  ).rows[0].id;
  app = await buildApp({ pool, logLevel: 'silent' });
  owner = await login(OWNER);
  approver = await login(APPROVER);
});

afterAll(async () => {
  await app?.close();
  await pool?.end();
});

describe('T-APR-01 approve executes the frozen arguments exactly once', () => {
  it('two concurrent approvals → one succeeds, one ALREADY_DECIDED; exactly one refund', async () => {
    await freshHeadphonesOrder();
    const { runId, approvalId } = await startRun(owner, 'refund_needs_approval');
    const both = await Promise.all([
      post(`/api/ws/${ws}/approvals/${approvalId}/approve`, approver),
      post(`/api/ws/${ws}/approvals/${approvalId}/approve`, approver),
    ]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.statusCode === 409)!.json().error.code).toBe('ALREADY_DECIDED');
    await drain(runtimeDeps(db));
    expect(await refundCount('ORD-1002')).toBe(1);
    const r = await pool.query(`SELECT status, outcome FROM runs WHERE id = $1`, [runId]);
    expect(r.rows[0]).toEqual({ status: 'succeeded', outcome: 'replied' });
    const audit = await pool.query(`SELECT action FROM audit_log WHERE target_id = $1`, [approvalId]);
    expect(audit.rows).toEqual([{ action: 'approval_approved' }]);
  });
});

describe('T-APR-02 reject', () => {
  it('→ APPROVAL_REJECTED goes back to the agent, no refund', async () => {
    await freshHeadphonesOrder();
    const { runId, approvalId } = await startRun(owner, 'refund_needs_approval');
    const res = await post(`/api/ws/${ws}/approvals/${approvalId}/reject`, approver, {
      note: 'Ask for photos',
    });
    expect(res.statusCode).toBe(200);
    await drain(runtimeDeps(db));
    const tc = await pool.query(
      `SELECT status, error->>'code' AS code FROM tool_calls WHERE run_id = $1 AND tool_name = 'create_refund'`,
      [runId],
    );
    expect(tc.rows).toEqual([{ status: 'rejected', code: 'APPROVAL_REJECTED' }]);
    expect(await refundCount('ORD-1002')).toBe(0);
  });
});

describe('T-APR-03 past-due approval, with no sweeper having run', () => {
  it('is listed as expired, deciding fails, and the run receives APPROVAL_EXPIRED', async () => {
    await freshHeadphonesOrder();
    const { runId, approvalId } = await startRun(owner, 'refund_needs_approval');
    await pool.query(`UPDATE approvals SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      approvalId,
    ]);
    const list = (await get(`/api/ws/${ws}/approvals`, approver)).json().approvals as {
      id: string;
      status: string;
    }[];
    expect(list.find((a) => a.id === approvalId)?.status).toBe('expired');
    const res = await post(`/api/ws/${ws}/approvals/${approvalId}/approve`, approver);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('APPROVAL_EXPIRED');
    await drain(runtimeDeps(db));
    const tc = await pool.query(
      `SELECT status, error->>'code' AS code FROM tool_calls WHERE run_id = $1 AND tool_name = 'create_refund'`,
      [runId],
    );
    expect(tc.rows).toEqual([{ status: 'expired', code: 'APPROVAL_EXPIRED' }]);
    expect(await refundCount('ORD-1002')).toBe(0);
  });

  it('expiry on decide alone (no read first) also expires it', async () => {
    await freshHeadphonesOrder();
    const { approvalId } = await startRun(owner, 'refund_needs_approval');
    await pool.query(`UPDATE approvals SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      approvalId,
    ]);
    const res = await post(`/api/ws/${ws}/approvals/${approvalId}/reject`, approver);
    expect(res.json().error.code).toBe('APPROVAL_EXPIRED');
    const a = await pool.query(`SELECT status FROM approvals WHERE id = $1`, [approvalId]);
    expect(a.rows[0].status).toBe('expired');
  });
});

describe('T-APR-04 separation of duties', () => {
  it("the run's starter cannot approve; a non-approver cannot approve", async () => {
    await freshHeadphonesOrder();
    const { approvalId } = await startRun(approver, 'refund_needs_approval'); // the approver started this run
    const self = await post(`/api/ws/${ws}/approvals/${approvalId}/approve`, approver);
    expect(self.statusCode).toBe(403);
    expect(self.json().error.code).toBe('SELF_APPROVAL');
    const builder = await post(`/api/ws/${ws}/approvals/${approvalId}/approve`, owner); // owner has no approver role
    expect(builder.statusCode).toBe(403);
    const a = await pool.query(`SELECT status FROM approvals WHERE id = $1`, [approvalId]);
    expect(a.rows[0].status).toBe('pending');
    await post(
      `/api/ws/${ws}/runs/${(await pool.query(`SELECT run_id FROM approvals WHERE id = $1`, [approvalId])).rows[0].run_id}/cancel`,
      owner,
    );
  });
});

describe('T-APR-05 state changed between request and approval', () => {
  it('→ denied at execution by the locked recheck, nothing more written', async () => {
    await freshHeadphonesOrder();
    const { runId, approvalId } = await startRun(owner, 'refund_needs_approval');
    // Someone refunds the item another way while the approval waits.
    await pool.query(
      `INSERT INTO refunds (id, workspace_id, payment_id, order_id, order_item_id, quantity, amount_paise, reason, idempotency_key)
       SELECT gen_random_uuid(), i.workspace_id, p.id, o.id, i.id, 1, 749900, 'damaged', 'manual:apr05'
         FROM order_items i JOIN orders o ON o.id = i.order_id JOIN payments p ON p.order_id = o.id
        WHERE o.workspace_id = $1 AND o.number = 'ORD-1002'`,
      [ws],
    );
    expect((await post(`/api/ws/${ws}/approvals/${approvalId}/approve`, approver)).statusCode).toBe(200);
    await drain(runtimeDeps(db));
    const tc = await pool.query(
      `SELECT status, error->>'code' AS code FROM tool_calls WHERE run_id = $1 AND tool_name = 'create_refund'`,
      [runId],
    );
    expect(tc.rows).toEqual([{ status: 'denied', code: 'ALREADY_REFUNDED' }]);
    expect(await refundCount('ORD-1002')).toBe(1); // only the manual one
  });
});

describe('T-RUN-09 cancel', () => {
  it('while running: the worker stops between steps', async () => {
    const conv = (
      await post(`/api/ws/${ws}/conversations`, owner, { agentId, customerId: asha, llmMode: 'fake' })
    ).json().conversationId as string;
    const runId = (
      await post(`/api/ws/${ws}/conversations/${conv}/messages`, owner, { content: text('order_status') })
    ).json().runId as string;
    const lease = (await claimNext(db, 'w'))!;
    const res = await post(`/api/ws/${ws}/runs/${runId}/cancel`, owner);
    expect(res.json()).toEqual({ status: 'running' }); // requested; the worker finishes the cancel
    await advance(runtimeDeps(db), lease);
    const r = await pool.query(`SELECT status, step_count FROM runs WHERE id = $1`, [runId]);
    expect(r.rows[0]).toEqual({ status: 'cancelled', step_count: 0 });
  });

  it('while waiting for approval: cancelled at once, approval cancelled, deciding fails', async () => {
    await freshHeadphonesOrder();
    const { runId, approvalId } = await startRun(owner, 'refund_needs_approval');
    expect((await post(`/api/ws/${ws}/runs/${runId}/cancel`, owner)).json()).toEqual({ status: 'cancelled' });
    const res = await post(`/api/ws/${ws}/approvals/${approvalId}/approve`, approver);
    expect(res.json().error.code).toBe('ALREADY_DECIDED');
    await drain(runtimeDeps(db));
    expect(await refundCount('ORD-1002')).toBe(0);
  });
});
