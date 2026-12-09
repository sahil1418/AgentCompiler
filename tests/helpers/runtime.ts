import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { fakeProvider } from '../../src/core/llm/fake/provider.js';
import type { LlmOutcome, LlmProvider, NeutralRequest, NeutralTurn } from '../../src/core/llm/types.js';
import { advance, type RuntimeDeps } from '../../src/core/runtime/advance.js';
import { claimNext } from '../../src/core/runtime/lease.js';
import { specHash } from '../../src/core/spec/canonical.js';
import type { AgentSpec } from '../../src/core/spec/schema.js';
import { createDb, type Db } from '../../src/db/client.js';
import { seedSupportData } from '../../src/seed/support-data.js';
import { DEMO_SUPPORT_SPEC } from '../../src/seed/support-spec.js';

/** Runtime test helpers. Every helper writes real rows; nothing is mocked except the model response. */
export type World = { ws: string; asha: string; rahul: string; agentId: string; versionId: string };

export async function createWorld(
  client: pg.Client,
  kind: 'standard' | 'demo' = 'demo',
  spec: AgentSpec = DEMO_SUPPORT_SPEC,
): Promise<World> {
  const expires = kind === 'demo' ? `now() + interval '1 day'` : 'NULL';
  const w = await client.query(
    `INSERT INTO workspaces (id, name, kind, expires_at) VALUES (gen_random_uuid(), 'Runtime test', $1, ${expires}) RETURNING id`,
    [kind],
  );
  const ws = w.rows[0].id as string;
  const { asha, rahul } = await seedSupportData(drizzle(client), ws);
  const a = await client.query(
    `INSERT INTO agents (id, workspace_id, name, domain) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`,
    [ws, spec.name, spec.domain],
  );
  const agentId = a.rows[0].id as string;
  const v = await client.query(
    `INSERT INTO agent_versions (id, workspace_id, agent_id, version_number, spec, spec_hash, platform_policy_version, source)
     VALUES (gen_random_uuid(), $1, $2, 1, $3, $4, 1, 'manual') RETURNING id`,
    [ws, agentId, JSON.stringify(spec), specHash(spec)],
  );
  const versionId = v.rows[0].id as string;
  await client.query(`UPDATE agents SET active_version_id = $1 WHERE id = $2`, [versionId, agentId]);
  return { ws, asha, rahul, agentId, versionId };
}

export async function newConversation(
  client: pg.Client,
  w: World,
  mode: 'fake' | 'real' = 'fake',
): Promise<string> {
  const c = await client.query(
    `INSERT INTO conversations (id, workspace_id, agent_id, agent_version_id, customer_id, llm_mode)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5) RETURNING id`,
    [w.ws, w.agentId, w.versionId, w.asha, mode],
  );
  return c.rows[0].id as string;
}

/** What POST …/messages does: one queued run plus the customer message, in one transaction. */
export async function sendCustomerMessage(
  client: pg.Client,
  w: World,
  conversationId: string,
  text: string,
): Promise<string> {
  await client.query('BEGIN');
  try {
    const r = await client.query(
      `INSERT INTO runs (id, workspace_id, agent_id, agent_version_id, conversation_id, acting_customer_id, trigger, llm_mode, provider, model)
       SELECT gen_random_uuid(), workspace_id, agent_id, agent_version_id, id, customer_id, 'customer_message', llm_mode, 'fake', 'fake'
         FROM conversations WHERE id = $1 RETURNING id`,
      [conversationId],
    );
    const runId = r.rows[0].id as string;
    await client.query(
      `INSERT INTO messages (id, workspace_id, conversation_id, role, content, run_id) VALUES (gen_random_uuid(), $1, $2, 'customer', $3, $4)`,
      [w.ws, conversationId, text, runId],
    );
    await client.query('COMMIT');
    return runId;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

export function runtimeDeps(db: Db, provider: LlmProvider = fakeProvider): RuntimeDeps {
  return { db, providerFor: () => provider, retryDelaysMs: [0, 0, 0] };
}

/** Claims and advances runs until nothing is claimable (what the worker does, without timers). */
export async function drain(deps: RuntimeDeps): Promise<number> {
  for (let n = 0; n < 200; n++) {
    const lease = await claimNext(deps.db, 'test-worker');
    if (!lease) return n;
    await advance(deps, lease);
  }
  throw new Error('drain did not settle after 200 claims');
}

/** Records every request, and answers from a list (or a function), for tests that script the model. */
export function scriptedProvider(script: ((req: NeutralRequest, i: number) => LlmOutcome) | LlmOutcome[]) {
  const requests: NeutralRequest[] = [];
  const provider: LlmProvider = {
    provider: 'fake',
    model: 'fake',
    mode: 'fake',
    generate: async (req) => {
      requests.push(structuredClone(req));
      const i = requests.length - 1;
      const out = typeof script === 'function' ? script(req, i) : script[i];
      if (!out) throw new Error(`scripted provider has no response #${i}`);
      return out;
    },
    replayTurn: (raw): NeutralTurn => fakeProvider.replayTurn(raw),
  };
  return { provider, requests };
}

export const toolCallsOut = (...calls: { name: string; args: unknown }[]): LlmOutcome => {
  const toolCalls = calls.map((c, i) => ({ id: `s_${i}_${Math.random().toString(36).slice(2, 8)}`, ...c }));
  return {
    outcome: 'tool_calls',
    toolCalls,
    usage: { inputTokens: 10, outputTokens: 5 },
    raw: { fake: true, toolCalls },
  };
};
export const textOut = (text: string): LlmOutcome => ({
  outcome: 'final_text',
  text,
  usage: { inputTokens: 10, outputTokens: 5 },
  raw: { fake: true, text },
});

/** Records an approver's decision and re-queues the run, as the phase 6 approval service will. */
export async function decide(
  client: pg.Client,
  runId: string,
  status: 'approved' | 'rejected',
  note?: string,
): Promise<void> {
  const r = await client.query(
    `UPDATE approvals SET status = $2, decided_at = now(), note = $3 WHERE run_id = $1 AND status = 'pending' RETURNING id`,
    [runId, status, note ?? null],
  );
  if (r.rowCount !== 1) throw new Error('no pending approval to decide');
  await client.query(
    `UPDATE runs SET status = 'queued', next_attempt_at = now() WHERE id = $1 AND status = 'waiting_approval'`,
    [runId],
  );
}

export async function runRow(client: pg.Client, runId: string) {
  return (await client.query(`SELECT * FROM runs WHERE id = $1`, [runId])).rows[0] as {
    status: string;
    outcome: string | null;
    failure_reason: string | null;
    reclaim_count: number;
    lease_token: number;
  };
}

export async function agentReply(client: pg.Client, runId: string): Promise<string | null> {
  const r = await client.query(`SELECT content FROM messages WHERE run_id = $1 AND role = 'agent'`, [runId]);
  return (r.rows[0]?.content as string | undefined) ?? null;
}

export async function refundsFor(client: pg.Client, ws: string, orderNumber: string) {
  const r = await client.query(
    `SELECT r.quantity, r.amount_paise FROM refunds r JOIN orders o ON o.id = r.order_id WHERE r.workspace_id = $1 AND o.number = $2`,
    [ws, orderNumber],
  );
  return r.rows as { quantity: number; amount_paise: number }[];
}

export async function connect(url: string): Promise<{ client: pg.Client; pool: pg.Pool; db: Db }> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  return { client, pool, db: createDb(pool) };
}
