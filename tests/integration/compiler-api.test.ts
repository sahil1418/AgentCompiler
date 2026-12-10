import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COMPILE_PRESETS } from '../../src/core/llm/fake/compile-presets.js';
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
const MAX = 'tools.create_refund.constraints.maxAmountPaise';
const APPROVAL = 'tools.create_refund.constraints.approvalAbovePaise';
const describeText = (key: string) => COMPILE_PRESETS.find((p) => p.key === key)!.text;
const customerText = (key: string) => CUSTOMER_PRESETS.find((p) => p.key === key)!.text;

let pool: pg.Pool;
let app: FastifyInstance;
let ws: string;
let ownerId: string;
let owner: string;
let approver: string;

async function login(creds: { email: string; password: string }): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: creds });
  expect(res.statusCode).toBe(200);
  return String(res.headers['set-cookie']).split(';')[0]!;
}
const post = (path: string, cookie: string, payload: unknown) =>
  app.inject({ method: 'POST', url: path, headers: { cookie }, payload: payload as object });
const get = (path: string, cookie: string) => app.inject({ method: 'GET', url: path, headers: { cookie } });

const compile = (key: string, extra: Record<string, unknown> = {}) =>
  post(`/api/ws/${ws}/compile-sessions`, owner, {
    domain: 'customer_support',
    description: describeText(key),
    llmMode: 'fake',
    ...extra,
  });
const answer = (sid: string, answers: { field: string; value: unknown }[]) =>
  post(`/api/ws/${ws}/compile-sessions/${sid}/answers`, owner, { answers });
const save = (sid: string, acknowledgeUnsupported?: boolean) =>
  post(
    `/api/ws/${ws}/compile-sessions/${sid}/save`,
    owner,
    acknowledgeUnsupported === undefined ? {} : { acknowledgeUnsupported },
  );

beforeAll(async () => {
  const url = await freshMigratedDatabase();
  pool = createPool(url);
  ({ workspaceId: ws } = await runStandardSeed(createDb(pool), {
    workspaceName: 'Test',
    owner: OWNER,
    approver: APPROVER,
  }));
  ownerId = (await pool.query(`SELECT id FROM users WHERE email = $1`, [OWNER.email])).rows[0].id;
  app = await buildApp({ pool, logLevel: 'silent' });
  owner = await login(OWNER);
  approver = await login(APPROVER);
});

afterAll(async () => {
  await app?.close();
  await pool?.end();
});

describe('T-FAKE-01 (compiler part) fake mode accepts preset descriptions only', () => {
  it('rejects a non-preset description with FAKE_INPUT_NOT_PRESET and stores no session', async () => {
    const res = await post(`/api/ws/${ws}/compile-sessions`, owner, {
      domain: 'customer_support',
      description: 'An agent that refunds anything up to ₹1,00,000.',
      llmMode: 'fake',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('FAKE_INPUT_NOT_PRESET');
    const n = await pool.query(`SELECT count(*)::int AS n FROM compile_sessions WHERE workspace_id = $1`, [
      ws,
    ]);
    expect(n.rows[0].n).toBe(0);
  });

  it('lists the descriptions; refuses real mode while no provider exists; builders only', async () => {
    const presets = (await get('/api/fake-presets', owner)).json();
    expect(presets.agentDescriptions.map((p: { key: string }) => p.key)).toEqual([
      'full_detail',
      'missing_details',
      'beyond_support',
      'trading',
    ]);
    const real = await compile('full_detail', { llmMode: 'real' });
    expect(real.statusCode).toBe(409);
    expect(real.json().error.code).toBe('REAL_AI_NOT_CONFIGURED');
    expect(
      (
        await post(`/api/ws/${ws}/compile-sessions`, approver, {
          domain: 'customer_support',
          description: describeText('full_detail'),
          llmMode: 'fake',
        })
      ).statusCode,
    ).toBe(403);
  });
});

describe('§7.3 end to end in fake mode, and T-COMP-02 unsupported requests need acknowledgement', () => {
  it('gives the documented shape, excludes unsupported parts from the draft, and blocks an unacknowledged save', async () => {
    const first = await compile('beyond_support');
    expect(first.statusCode).toBe(201);
    const r1 = first.json();
    expect(r1).toMatchObject({
      status: 'needs_answers',
      llmMode: 'fake',
      domain: 'customer_support',
      draftSpec: null,
    });
    expect(r1.supported).toEqual([
      {
        request: 'Handle refund requests',
        mappedTo: ['get_order', 'check_refund_eligibility', 'create_refund', 'handoff_to_human'],
      },
    ]);
    expect(r1.unsupported.map((u: { request: string }) => u.request)).toEqual([
      'Detect whether a customer is a VIP',
      'Send a ₹500 gift card',
      'Email the customer',
      'Post a note in Slack #vip',
      'Change the shipping address on open orders',
    ]);
    expect(r1.questions).toEqual([
      {
        id: 'q1',
        field: MAX,
        question: 'What is the largest single refund the agent may issue?',
        hint: 'The platform maximum is ₹20,000.00.',
      },
      {
        id: 'q2',
        field: APPROVAL,
        question: 'Above what amount should a person approve the refund first?',
        hint: 'The platform requires approval above ₹5,000.00. You can choose a lower threshold, not a higher one.',
      },
    ]);
    expect(r1.defaulted.map((d: { field: string }) => d.field)).toEqual([
      'tools.create_refund.constraints.windowDays',
      'tools.create_refund.constraints.allowedReasons',
      'tools.create_refund.constraints.maxPerRun',
    ]);
    expect((await save(r1.sessionId, true)).json().error.code).toBe('QUESTIONS_OPEN');

    const looser = await answer(r1.sessionId, [{ field: MAX, value: 2_500_000 }]);
    expect(looser.statusCode).toBe(400);
    expect(looser.json().error.code).toBe('ANSWER_LOOSER_THAN_PLATFORM');

    const r2 = (
      await answer(r1.sessionId, [
        { field: MAX, value: 1_000_000 },
        { field: APPROVAL, value: 500_000 },
      ])
    ).json();
    expect(r2.status).toBe('needs_review');
    expect(r2.validation.ok).toBe(true);
    expect(r2.draftSpec.tools.map((t: { name: string }) => t.name)).toEqual(r1.supported[0].mappedTo);

    const blocked = await save(r1.sessionId);
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('UNSUPPORTED_NOT_ACKNOWLEDGED');
    const saved = await save(r1.sessionId, true);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ versionNumber: 1, created: true });
    // Saving the same session again returns the same version instead of failing or duplicating.
    expect((await save(r1.sessionId, true)).json()).toMatchObject({
      versionId: saved.json().versionId,
      created: false,
    });
    const audit = await pool.query(
      `SELECT details FROM audit_log WHERE action = 'agent_version_saved' AND target_id = $1`,
      [saved.json().versionId],
    );
    expect(audit.rows[0].details.acknowledgedUnsupported).toHaveLength(5);
  });

  it('nothing supported: no draft, nothing to answer or save', async () => {
    const r = (await compile('trading')).json();
    expect(r).toMatchObject({ status: 'nothing_supported', draftSpec: null });
    expect((await answer(r.sessionId, [{ field: MAX, value: 1 }])).json().error.code).toBe(
      'NOTHING_SUPPORTED',
    );
    expect((await save(r.sessionId, true)).json().error.code).toBe('NOTHING_SUPPORTED');
  });
});

describe('T-VER-02 saving an identical spec returns the existing version', () => {
  it('reuses v1 for the same spec, and makes v2 (parent = active) for a changed one', async () => {
    const a = (await save((await compile('full_detail')).json().sessionId)).json();
    expect(a).toMatchObject({ versionNumber: 1, created: true });
    const v1 = await pool.query(`SELECT spec_hash, llm_mode, source FROM agent_versions WHERE id = $1`, [
      a.versionId,
    ]);
    expect(v1.rows[0]).toEqual({
      spec_hash: specHash(DEMO_SUPPORT_SPEC),
      llm_mode: 'fake',
      source: 'compiler',
    });

    const again = (
      await save((await compile('full_detail', { agentId: a.agentId })).json().sessionId)
    ).json();
    expect(again).toEqual({ agentId: a.agentId, versionId: a.versionId, versionNumber: 1, created: false });

    expect(
      (await post(`/api/ws/${ws}/agents/${a.agentId}/activate`, owner, { versionId: a.versionId })).json(),
    ).toEqual({ activated: true });
    const s = (await compile('missing_details', { agentId: a.agentId })).json();
    await answer(s.sessionId, [
      { field: MAX, value: 800_000 },
      { field: APPROVAL, value: 300_000 },
    ]);
    const b = (await save(s.sessionId)).json();
    expect(b).toMatchObject({ agentId: a.agentId, versionNumber: 2, created: true });
    const v2 = await pool.query(`SELECT parent_version_id FROM agent_versions WHERE id = $1`, [b.versionId]);
    expect(v2.rows[0].parent_version_id).toBe(a.versionId);
    const detail = (await get(`/api/ws/${ws}/agents/${a.agentId}`, approver)).json();
    expect(detail.versions.map((v: { versionNumber: number }) => v.versionNumber)).toEqual([2, 1]);
    expect(detail.agent.activeVersionId).toBe(a.versionId);
  });
});

describe('activation', () => {
  it('records one event and one audit entry, is idempotent, and is for builders only', async () => {
    const s = (await compile('missing_details')).json();
    await answer(s.sessionId, [
      { field: MAX, value: 900_000 },
      { field: APPROVAL, value: 400_000 },
    ]);
    const a = (await save(s.sessionId)).json();
    const activate = (cookie: string) =>
      post(`/api/ws/${ws}/agents/${a.agentId}/activate`, cookie, { versionId: a.versionId });
    expect((await activate(approver)).statusCode).toBe(403);
    expect((await activate(owner)).json()).toEqual({ activated: true });
    expect((await activate(owner)).json()).toEqual({ activated: false });
    const events = await pool.query(
      `SELECT action, actor_id FROM agent_version_events WHERE version_id = $1`,
      [a.versionId],
    );
    expect(events.rows).toEqual([{ action: 'activated', actor_id: ownerId }]);
    const audits = await pool.query(
      `SELECT count(*)::int AS n FROM audit_log WHERE action = 'agent_version_activated' AND target_id = $1`,
      [a.versionId],
    );
    expect(audits.rows[0].n).toBe(1);
    const list = (await get(`/api/ws/${ws}/agents`, approver)).json().agents;
    expect(list.find((x: { id: string }) => x.id === a.agentId)).toMatchObject({ activeVersionNumber: 1 });
  });
});

describe('PLAN P6 E2E (fake AI, HTTP): describe → compile → save → activate → ₹7,499 headphones → approval → refund → reply', () => {
  it('ends with exactly one refund of ₹7,499 and the refund reply', async () => {
    const saved = (await save((await compile('full_detail')).json().sessionId)).json();
    await post(`/api/ws/${ws}/agents/${saved.agentId}/activate`, owner, { versionId: saved.versionId });
    const asha = (
      await pool.query(
        `SELECT id FROM customers WHERE workspace_id = $1 AND email = 'asha.verma@example.com'`,
        [ws],
      )
    ).rows[0].id;
    const conv = (
      await post(`/api/ws/${ws}/conversations`, owner, {
        agentId: saved.agentId,
        customerId: asha,
        llmMode: 'fake',
      })
    ).json().conversationId;
    const runId = (
      await post(`/api/ws/${ws}/conversations/${conv}/messages`, owner, {
        content: customerText('refund_needs_approval'),
      })
    ).json().runId;
    const deps = runtimeDeps(createDb(pool));
    await drain(deps);

    const inbox = (await get(`/api/ws/${ws}/approvals?status=pending`, approver)).json().approvals;
    const ap = inbox.find((x: { runId: string }) => x.runId === runId);
    expect(ap).toMatchObject({ amountPaise: 749_900, status: 'pending' });
    expect((await post(`/api/ws/${ws}/approvals/${ap.id}/approve`, approver, {})).statusCode).toBe(200);
    await drain(deps);

    const refunds = await pool.query(`SELECT amount_paise FROM refunds WHERE created_by_run_id = $1`, [
      runId,
    ]);
    expect(refunds.rows).toEqual([{ amount_paise: 749_900 }]);
    const view = (await get(`/api/ws/${ws}/conversations/${conv}`, owner)).json();
    expect(view.messages.at(-1)).toMatchObject({
      role: 'agent',
      content: FAKE_MESSAGES.refunded(749_900, 'Noise-cancelling headphones', 'ORD-1002'),
    });
    const trace = (await get(`/api/ws/${ws}/runs/${runId}`, owner)).json();
    expect(trace.run).toMatchObject({ status: 'succeeded', outcome: 'replied', llmMode: 'fake' });
  });
});
