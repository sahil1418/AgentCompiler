import type pg from 'pg';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../../src/core/errors.js';
import { ProviderLimitError, withQuota } from '../../src/core/llm/gated.js';
import {
  QUOTA_EXHAUSTED_MESSAGE,
  remainingQuota,
  reserveQuota,
  settleQuota,
  type QuotaLimits,
} from '../../src/core/llm/quota.js';
import type { LlmProvider } from '../../src/core/llm/types.js';
import { createDb, type Db } from '../../src/db/client.js';
import { freshMigratedDatabase } from '../helpers/db.js';
import {
  connect,
  createWorld,
  drain,
  newConversation,
  runRow,
  runtimeDeps,
  sendCustomerMessage,
  textOut,
  type World,
} from '../helpers/runtime.js';

let url: string;
let client: pg.Client;
let pool: pg.Pool;
let db: Db;

const LIMITS: QuotaLimits = {
  dayResetTz: 'America/Los_Angeles',
  appPerMinuteRequests: 1000,
  appPerDay: { requests: 1000, tokens: 10_000_000 },
  ownerReserve: { requests: 0, tokens: 0 },
  workspacePerDay: { requests: 1000, tokens: 10_000_000 },
  visitorPerDay: { requests: 1000, tokens: 10_000_000 },
};
const ctx = (w: World) => ({
  workspaceId: w.ws,
  runId: null,
  purpose: 'agent_step' as const,
  provider: 'test',
  model: 'test-model',
});
const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof AppError) return e.code;
    throw e;
  }
  throw new Error('expected an AppError');
};
const window = async (scope: string, key: string) =>
  (
    await client.query(
      `SELECT requests, tokens::int AS tokens FROM llm_quota_windows WHERE scope = $1 AND scope_key = $2 AND window_kind = 'day'`,
      [scope, key],
    )
  ).rows[0];

/** A stand-in for a real provider: real mode, scripted answers or errors, counts its calls. */
function realStub(answer: () => ReturnType<LlmProvider['generate']>) {
  let calls = 0;
  const provider: LlmProvider = {
    provider: 'stub',
    model: 'stub-model',
    mode: 'real',
    generate: async () => {
      calls++;
      return answer();
    },
    replayTurn: () => ({ role: 'assistant', text: '' }),
  };
  return { provider, calls: () => calls };
}

beforeAll(async () => {
  url = await freshMigratedDatabase();
  ({ client, pool, db } = await connect(url));
});
afterAll(async () => {
  await client?.end();
  await pool?.end();
});
beforeEach(async () => {
  await client.query(`DELETE FROM llm_quota_windows`);
});

describe('T-QUO-01 concurrent reservations never exceed a limit', () => {
  it('20 parallel attempts against a workspace limit of 10 → exactly 10 succeed', async () => {
    const w = await createWorld(client, 'standard');
    const wide = new Pool({ connectionString: url, max: 20 });
    try {
      const limits = { ...LIMITS, workspacePerDay: { requests: 10, tokens: 10_000_000 } };
      const wdb = createDb(wide);
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, () => reserveQuota(wdb, limits, ctx(w), 100)),
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
      expect((await window('workspace', w.ws)).requests).toBe(10);
      const calls = await client.query(`SELECT count(*)::int AS n FROM llm_calls WHERE workspace_id = $1`, [
        w.ws,
      ]);
      expect(calls.rows[0].n).toBe(10);
    } finally {
      await wide.end();
    }
  });
});

describe('T-QUO-02 every attempt counts; tokens settle to actual usage', () => {
  it('a failed attempt keeps its request and estimate; a success settles to actual tokens', async () => {
    const w = await createWorld(client, 'standard');
    const a = await reserveQuota(db, LIMITS, ctx(w), 500);
    await settleQuota(db, a.callId, { ok: false, errorCode: 'LLM_ERROR' });
    const b = await reserveQuota(db, LIMITS, ctx(w), 500);
    await settleQuota(db, b.callId, { ok: true, usage: { inputTokens: 120, outputTokens: 30 } });
    await settleQuota(db, b.callId, { ok: true, usage: { inputTokens: 999, outputTokens: 999 } }); // no-op
    expect(await window('workspace', w.ws)).toEqual({ requests: 2, tokens: 500 + 150 });
    expect(await window('app', 'app')).toEqual({ requests: 2, tokens: 650 });
  });

  it('a retried run reserves again for every attempt', async () => {
    const w = await createWorld(client, 'standard');
    let n = 0;
    const stub = realStub(async () => {
      if (++n === 1) throw new Error('provider 500');
      return textOut('ok');
    });
    const gated = withQuota(stub.provider, { db, limits: LIMITS, workspaceId: w.ws, runId: null });
    const req = { system: 's', turns: [], tools: [] };
    await expect(gated.generate(req, { purpose: 'agent_step', maxOutputTokens: 100 })).rejects.toThrow(
      'provider 500',
    );
    await gated.generate(req, { purpose: 'agent_step', maxOutputTokens: 100 });
    expect((await window('workspace', w.ws)).requests).toBe(2);
    const st = await client.query(
      `SELECT status FROM llm_calls WHERE workspace_id = $1 ORDER BY created_at`,
      [w.ws],
    );
    expect(st.rows.map((r) => r.status)).toEqual(['failed', 'succeeded']);
  });
});

describe('T-QUO-03 demo workspaces cannot use the owner reserve', () => {
  it('with 3 app requests a day and 2 reserved: demo gets 1, standard still gets the rest', async () => {
    const limits = {
      ...LIMITS,
      appPerDay: { requests: 3, tokens: 10_000_000 },
      ownerReserve: { requests: 2, tokens: 0 },
    };
    const demo = await createWorld(client, 'demo');
    const std = await createWorld(client, 'standard');
    await reserveQuota(db, limits, ctx(demo), 10);
    expect(await codeOf(reserveQuota(db, limits, ctx(demo), 10))).toBe('QUOTA_EXHAUSTED');
    expect((await remainingQuota(db, limits, demo.ws)).requestsLeft).toBe(0);
    expect((await remainingQuota(db, limits, std.ws)).requestsLeft).toBe(2);
    await reserveQuota(db, limits, ctx(std), 10);
    await reserveQuota(db, limits, ctx(std), 10);
    expect(await codeOf(reserveQuota(db, limits, ctx(std), 10))).toBe('QUOTA_EXHAUSTED');
  });

  it('a demo visitor has its own daily scope, keyed by the workspace visitor key', async () => {
    const demo = await createWorld(client, 'demo');
    await client.query(`UPDATE workspaces SET visitor_key = 'visitor-abc' WHERE id = $1`, [demo.ws]);
    const limits = { ...LIMITS, visitorPerDay: { requests: 1, tokens: 10_000_000 } };
    await reserveQuota(db, limits, ctx(demo), 10);
    expect(await codeOf(reserveQuota(db, limits, ctx(demo), 10))).toBe('QUOTA_EXHAUSTED');
    expect((await window('visitor', 'visitor-abc')).requests).toBe(1);
  });
});

describe('T-QUO-04 per-minute limit waits and retries; daily limit ends real AI for the day', () => {
  it('our per-minute limit → the run is re-queued with a wait, not failed', async () => {
    const w = await createWorld(client, 'standard');
    const limits = { ...LIMITS, appPerMinuteRequests: 0 };
    const stub = realStub(async () => textOut('never'));
    const deps = {
      ...runtimeDeps(db),
      providerFor: () => withQuota(stub.provider, { db, limits, workspaceId: w.ws, runId: null }),
    };
    const runId = await sendCustomerMessage(client, w, await newConversation(client, w, 'real'), 'hello');
    await drain(deps);
    const r = await client.query(
      `SELECT status, next_attempt_at > now() AS waits, reclaim_count FROM runs WHERE id = $1`,
      [runId],
    );
    expect(r.rows[0]).toEqual({ status: 'queued', waits: true, reclaim_count: 0 });
    expect(stub.calls()).toBe(0);
  });

  it('a provider daily 429 → QUOTA_EXHAUSTED with the fixed message, and no more provider calls today', async () => {
    const w = await createWorld(client, 'standard');
    const stub = realStub(async () => {
      throw new ProviderLimitError('day', 'daily limit');
    });
    const deps = {
      ...runtimeDeps(db),
      providerFor: () => withQuota(stub.provider, { db, limits: LIMITS, workspaceId: w.ws, runId: null }),
    };
    const conv = await newConversation(client, w, 'real');
    const runId = await sendCustomerMessage(client, w, conv, 'hello');
    await drain(deps);
    expect(await runRow(client, runId)).toMatchObject({
      status: 'failed',
      failure_reason: 'QUOTA_EXHAUSTED',
    });
    const msg = await client.query(`SELECT content FROM messages WHERE run_id = $1 AND role = 'system'`, [
      runId,
    ]);
    expect(msg.rows[0].content).toBe(QUOTA_EXHAUSTED_MESSAGE);

    const second = await sendCustomerMessage(client, w, conv, 'again');
    await drain(deps);
    expect(await runRow(client, second)).toMatchObject({
      status: 'failed',
      failure_reason: 'QUOTA_EXHAUSTED',
    });
    expect(stub.calls()).toBe(1); // the app-wide day was marked full; no second call went out
    expect((await remainingQuota(db, LIMITS, w.ws)).requestsLeft).toBe(0);
  });
});

describe('T-QUO-05 fake mode never consumes quota and is never chosen automatically', () => {
  it('a fake run uses no quota rows', async () => {
    const w = await createWorld(client, 'demo');
    const runId = await sendCustomerMessage(
      client,
      w,
      await newConversation(client, w, 'fake'),
      'What is the status of my order ORD-1002?',
    );
    await drain(runtimeDeps(db));
    expect((await runRow(client, runId)).status).toBe('succeeded');
    const rows = await client.query(`SELECT count(*)::int AS n FROM llm_quota_windows`);
    expect(rows.rows[0].n).toBe(0);
  });

  it('a fake provider cannot be put behind the quota gate, and an exhausted real run stays real', async () => {
    const fake = realStub(async () => textOut('x'));
    expect(() =>
      withQuota({ ...fake.provider, mode: 'fake' }, { db, limits: LIMITS, workspaceId: 'x', runId: null }),
    ).toThrow();
    const w = await createWorld(client, 'standard');
    const limits = { ...LIMITS, workspacePerDay: { requests: 0, tokens: 0 } };
    const deps = {
      ...runtimeDeps(db),
      providerFor: () => withQuota(fake.provider, { db, limits, workspaceId: w.ws, runId: null }),
    };
    const runId = await sendCustomerMessage(client, w, await newConversation(client, w, 'real'), 'hello');
    await drain(deps);
    expect(await runRow(client, runId)).toMatchObject({
      status: 'failed',
      failure_reason: 'QUOTA_EXHAUSTED',
      llm_mode: 'real',
    });
  });
});

describe('GET /quota', () => {
  it('says real AI is off when no limits are configured, and reports the tightest scope when on', async () => {
    const { buildApp } = await import('../../src/server/app.js');
    const { createSession } = await import('../../src/db/repos/sessions.js');
    const w = await createWorld(client, 'demo');
    const u = await client.query(
      `INSERT INTO users (id, email, name, demo_workspace_id) VALUES (gen_random_uuid(), $1, 'Demo Builder', $2) RETURNING id`,
      [`quota-${w.ws}@demo.invalid`, w.ws],
    );
    await client.query(`INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1, $2, 'builder')`, [
      w.ws,
      u.rows[0].id,
    ]);
    const cookie = `sid=${await createSession(db, u.rows[0].id)}`;
    const get = async (limits?: QuotaLimits) => {
      const app = await buildApp({
        pool,
        logLevel: 'silent',
        realAi: limits
          ? {
              provider: 'stub',
              model: 'stub-model',
              limits,
              agentProvider: () => {
                throw new Error('not used');
              },
              compilerModel: () => {
                throw new Error('not used');
              },
            }
          : null,
      });
      try {
        return (
          await app.inject({ method: 'GET', url: `/api/ws/${w.ws}/quota`, headers: { cookie } })
        ).json();
      } finally {
        await app.close();
      }
    };
    expect(await get()).toEqual({ realAi: false });
    const limits = { ...LIMITS, workspacePerDay: { requests: 5, tokens: 1000 } };
    await reserveQuota(db, limits, ctx(w), 100);
    expect(await get(limits)).toMatchObject({ realAi: true, requestsLeft: 4, tokensLeft: 900 });
  });
});
