import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../../src/core/errors.js';
import { fakeProvider } from '../../src/core/llm/fake/provider.js';
import { CUSTOMER_PRESETS } from '../../src/core/llm/fake/presets.js';
import { withQuota } from '../../src/core/llm/gated.js';
import type { QuotaLimits } from '../../src/core/llm/quota.js';
import type { RealAi } from '../../src/core/llm/real.js';
import type { LlmProvider } from '../../src/core/llm/types.js';
import type { RunRow } from '../../src/db/repos/runtime.js';
import { createSession } from '../../src/db/repos/sessions.js';
import type { Db } from '../../src/db/client.js';
import { buildApp } from '../../src/server/app.js';
import { freshMigratedDatabase } from '../helpers/db.js';
import { connect, createWorld, drain, runRow, runtimeDeps, textOut, type World } from '../helpers/runtime.js';

// Real mode end to end over HTTP, with a scripted stand-in for the provider (no network, no real AI).
let client: pg.Client;
let pool: pg.Pool;
let db: Db;
let w: World;
let cookie: string;

const LIMITS: QuotaLimits = {
  dayResetTz: 'UTC',
  appPerMinuteRequests: 100,
  appPerDay: { requests: 100, tokens: 10_000_000 },
  ownerReserve: { requests: 0, tokens: 0 },
  workspacePerDay: { requests: 1, tokens: 10_000_000 },
  visitorPerDay: { requests: 100, tokens: 10_000_000 },
};

let behaviour: 'answer' | 'timeout' = 'answer';
const stand_in: LlmProvider = {
  provider: 'stub',
  model: 'stub-model',
  mode: 'real',
  generate: async () => {
    if (behaviour === 'timeout') throw new AppError('LLM_TIMEOUT', 'The AI provider did not answer.', 504);
    return textOut('Hello from the real stand-in.');
  },
  replayTurn: (raw) => fakeProvider.replayTurn(raw),
};
const realAi = (limits: QuotaLimits): RealAi => ({
  provider: 'stub',
  model: 'stub-model',
  limits,
  agentProvider: (d, workspaceId, runId) => withQuota(stand_in, { db: d, limits, workspaceId, runId }),
  compilerModel: () => {
    throw new Error('not used here');
  },
});
const providerFor = (limits: QuotaLimits) => (run: RunRow) =>
  run.llmMode === 'fake' ? fakeProvider : realAi(limits).agentProvider(db, run.workspaceId, run.id);

async function withApp<T>(ai: RealAi | null, fn: (app: FastifyInstance) => Promise<T>): Promise<T> {
  const app = await buildApp({ pool, logLevel: 'silent', realAi: ai });
  try {
    return await fn(app);
  } finally {
    await app.close();
  }
}
const post = (app: FastifyInstance, url: string, payload: object) =>
  app.inject({ method: 'POST', url: `/api/ws/${w.ws}${url}`, headers: { cookie }, payload });

beforeAll(async () => {
  ({ client, pool, db } = await connect(await freshMigratedDatabase()));
  w = await createWorld(client, 'standard');
  const u = await client.query(
    `INSERT INTO users (id, email, name, password_hash) VALUES (gen_random_uuid(), 'real-mode@example.test', 'Builder', 'x') RETURNING id`,
  );
  await client.query(`INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1, $2, 'builder')`, [
    w.ws,
    u.rows[0].id,
  ]);
  cookie = `sid=${await createSession(db, u.rows[0].id)}`;
});
afterAll(async () => {
  await client?.end();
  await pool?.end();
});

describe('real mode over HTTP (stand-in provider)', () => {
  it('is refused when no provider is configured', async () => {
    await withApp(null, async (app) => {
      const r = await post(app, '/conversations', {
        agentId: w.agentId,
        customerId: w.asha,
        llmMode: 'real',
      });
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe('REAL_AI_NOT_CONFIGURED');
    });
  });

  it('a real run reserves quota; when the day is used up the next message is refused up front; fake still works', async () => {
    await withApp(realAi(LIMITS), async (app) => {
      const conv = (
        await post(app, '/conversations', { agentId: w.agentId, customerId: w.asha, llmMode: 'real' })
      ).json().conversationId as string;
      const first = await post(app, `/conversations/${conv}/messages`, { content: 'Where is my order?' });
      expect(first.statusCode).toBe(202);
      await drain({ ...runtimeDeps(db), providerFor: providerFor(LIMITS) });
      expect(await runRow(client, first.json().runId)).toMatchObject({
        status: 'succeeded',
        provider: 'stub',
      });
      const calls = await client.query(`SELECT status FROM llm_calls WHERE run_id = $1`, [
        first.json().runId,
      ]);
      expect(calls.rows).toEqual([{ status: 'succeeded' }]);

      const second = await post(app, `/conversations/${conv}/messages`, { content: 'And my other order?' });
      expect(second.statusCode).toBe(429);
      expect(second.json().error.code).toBe('QUOTA_EXHAUSTED');
      // A reviewer is always told how to keep going.
      expect(second.json().error.message).toContain('fake-AI mode');
      const quota = await app.inject({ method: 'GET', url: `/api/ws/${w.ws}/quota`, headers: { cookie } });
      expect(quota.json()).toMatchObject({ realAi: true, requestsLeft: 0 });

      // Fake mode is untouched by the real quota, and is never switched on by it.
      const fake = (
        await post(app, '/conversations', { agentId: w.agentId, customerId: w.asha, llmMode: 'fake' })
      ).json().conversationId as string;
      const text = CUSTOMER_PRESETS.find((p) => p.key === 'order_status')!.text;
      const f = await post(app, `/conversations/${fake}/messages`, { content: text });
      expect(f.statusCode).toBe(202);
      await drain({ ...runtimeDeps(db), providerFor: providerFor(LIMITS) });
      expect(await runRow(client, f.json().runId)).toMatchObject({ status: 'succeeded', llm_mode: 'fake' });
    });
  });

  it('a provider that times out fails only that real run; fake mode keeps working', async () => {
    const roomy = { ...LIMITS, workspacePerDay: { requests: 100, tokens: 10_000_000 } };
    behaviour = 'timeout';
    try {
      await withApp(realAi(roomy), async (app) => {
        const conv = (
          await post(app, '/conversations', { agentId: w.agentId, customerId: w.asha, llmMode: 'real' })
        ).json().conversationId as string;
        const r = await post(app, `/conversations/${conv}/messages`, { content: 'Hello?' });
        await drain({ ...runtimeDeps(db), providerFor: providerFor(roomy) });
        expect(await runRow(client, r.json().runId)).toMatchObject({
          status: 'failed',
          failure_reason: 'LLM_TIMEOUT',
        });

        const fake = (
          await post(app, '/conversations', { agentId: w.agentId, customerId: w.asha, llmMode: 'fake' })
        ).json().conversationId as string;
        const text = CUSTOMER_PRESETS.find((p) => p.key === 'order_status')!.text;
        const f = await post(app, `/conversations/${fake}/messages`, { content: text });
        await drain({ ...runtimeDeps(db), providerFor: providerFor(roomy) });
        expect((await runRow(client, f.json().runId)).status).toBe('succeeded');
      });
    } finally {
      behaviour = 'answer';
    }
  });
});
