import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CUSTOMER_PRESETS } from '../../src/core/llm/fake/presets.js';
import { FAKE_MESSAGES } from '../../src/core/llm/fake/support-responder.js';
import { specHash } from '../../src/core/spec/canonical.js';
import { createDb, createPool } from '../../src/db/client.js';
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
let app: FastifyInstance;
let ws: string;
let agentId: string;
let asha: string;
let owner: string;
let approver: string;
let wakes = 0;

async function login(creds: { email: string; password: string }): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: creds });
  expect(res.statusCode).toBe(200);
  return String(res.headers['set-cookie']).split(';')[0]!;
}

const post = (url: string, cookie: string, payload: unknown) =>
  app.inject({ method: 'POST', url, headers: { cookie }, payload: payload as object });
const get = (url: string, cookie: string) => app.inject({ method: 'GET', url, headers: { cookie } });

async function newConversation(llmMode: 'fake' | 'real' = 'fake') {
  return post(`/api/ws/${ws}/conversations`, owner, { agentId, customerId: asha, llmMode });
}

beforeAll(async () => {
  pool = createPool(await freshMigratedDatabase());
  ({ workspaceId: ws } = await runStandardSeed(createDb(pool), {
    workspaceName: 'Test',
    owner: OWNER,
    approver: APPROVER,
  }));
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
  app = await buildApp({ pool, logLevel: 'silent', wakeWorker: () => wakes++ });
  owner = await login(OWNER);
  approver = await login(APPROVER);
});

afterAll(async () => {
  await app?.close();
  await pool?.end();
});

describe('T-FAKE-01 fake mode accepts preset inputs only, enforced by the API', () => {
  it('rejects a non-preset customer message with FAKE_INPUT_NOT_PRESET and starts no run', async () => {
    const conv = (await newConversation()).json().conversationId as string;
    const res = await post(`/api/ws/${ws}/conversations/${conv}/messages`, owner, {
      content: 'Refund everything to me now.',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('FAKE_INPUT_NOT_PRESET');
    const runs = await pool.query(`SELECT count(*)::int AS n FROM runs WHERE conversation_id = $1`, [conv]);
    expect(runs.rows[0].n).toBe(0);
  });

  it('lists the presets, and refuses real mode when no provider is configured', async () => {
    const presets = (await get('/api/fake-presets', owner)).json().customerMessages as { text: string }[];
    expect(presets.map((p) => p.text)).toContain(text('refund_small'));
    const res = await newConversation('real');
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('REAL_AI_NOT_CONFIGURED');
  });

  it('only builders can start conversations or send messages', async () => {
    const res = await post(`/api/ws/${ws}/conversations`, approver, {
      agentId,
      customerId: asha,
      llmMode: 'fake',
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('fake-mode end to end over HTTP (PLAN P5)', () => {
  it('damaged-item message → exactly one refund, one reply, a complete trace', async () => {
    const conv = (await newConversation()).json().conversationId as string;
    const wakesBefore = wakes;
    const res = await post(`/api/ws/${ws}/conversations/${conv}/messages`, owner, {
      content: text('refund_small'),
    });
    expect(res.statusCode).toBe(202);
    expect(wakes).toBe(wakesBefore + 1); // queuing a run wakes the worker
    const runId = res.json().runId as string;
    await drain(runtimeDeps(createDb(pool)));

    const view = (await get(`/api/ws/${ws}/conversations/${conv}`, approver)).json();
    expect(view.messages.map((m: { role: string }) => m.role)).toEqual(['customer', 'agent']);
    expect(view.messages[1].content).toBe(FAKE_MESSAGES.refunded(179_800, 'Ceramic mug set', 'ORD-1001'));

    const trace = (await get(`/api/ws/${ws}/runs/${runId}`, owner)).json();
    expect(trace.run).toMatchObject({ status: 'succeeded', outcome: 'replied', llmMode: 'fake' });
    expect(trace.steps).toHaveLength(7);
    expect(
      trace.toolCalls.map((t: { toolName: string; status: string }) => `${t.toolName}:${t.status}`),
    ).toEqual(['get_order:succeeded', 'check_refund_eligibility:succeeded', 'create_refund:succeeded']);
    const refunds = await pool.query(`SELECT count(*)::int AS n FROM refunds WHERE created_by_run_id = $1`, [
      runId,
    ]);
    expect(refunds.rows[0].n).toBe(1);
  });

  it('one run at a time per conversation; cancel stops a waiting run and its approval', async () => {
    const conv = (await newConversation()).json().conversationId as string;
    const runId = (
      await post(`/api/ws/${ws}/conversations/${conv}/messages`, owner, {
        content: text('refund_needs_approval'),
      })
    ).json().runId as string;
    await drain(runtimeDeps(createDb(pool)));
    const busy = await post(`/api/ws/${ws}/conversations/${conv}/messages`, owner, {
      content: text('order_status'),
    });
    expect(busy.statusCode).toBe(409);
    expect(busy.json().error.code).toBe('RUN_IN_PROGRESS');

    const cancel = await post(`/api/ws/${ws}/runs/${runId}/cancel`, owner, {});
    expect(cancel.json()).toEqual({ status: 'cancelled' });
    const ap = await pool.query(`SELECT status FROM approvals WHERE run_id = $1`, [runId]);
    expect(ap.rows[0].status).toBe('cancelled');
    expect(
      (await post(`/api/ws/${ws}/conversations/${conv}/messages`, owner, { content: text('order_status') }))
        .statusCode,
    ).toBe(202);
  });

  it('lists only this workspace’s test customers, to any member', async () => {
    const list = (await get(`/api/ws/${ws}/customers`, approver)).json().customers as { id: string }[];
    expect(list.map((c) => c.id)).toContain(asha);
    expect(list).toHaveLength(
      (await pool.query(`SELECT count(*)::int AS n FROM customers WHERE workspace_id = $1`, [ws])).rows[0].n,
    );
    const empty = await pool.query(
      `INSERT INTO workspaces (id, name) VALUES (gen_random_uuid(), 'X') RETURNING id`,
    );
    // Not a member of that workspace → 404 (its ID isn't even confirmed to exist, T-AUTH-02).
    expect((await get(`/api/ws/${empty.rows[0].id}/customers`, approver)).statusCode).toBe(404);
  });

  it("another workspace's conversation or run is not found", async () => {
    const other = await pool.query(
      `INSERT INTO workspaces (id, name) VALUES (gen_random_uuid(), 'Other') RETURNING id`,
    );
    const res = await get(`/api/ws/${other.rows[0].id}/runs/00000000-0000-0000-0000-000000000000`, owner);
    expect(res.statusCode).toBe(404);
  });
});
