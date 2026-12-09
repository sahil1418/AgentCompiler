import type pg from 'pg';
import { specHash } from '../../src/core/spec/canonical.js';
import type { AgentSpec } from '../../src/core/spec/schema.js';
import { DEMO_SUPPORT_SPEC } from '../../src/seed/support-spec.js';

export type AgentFixture = { agentId: string; versionId: string; conversationId: string; runId: string };

/** An agent with one version, a conversation for a customer, and a queued run. */
export async function createAgentFixture(
  client: pg.Client,
  workspaceId: string,
  customerId: string,
  spec: AgentSpec = DEMO_SUPPORT_SPEC,
): Promise<AgentFixture> {
  const a = await client.query(
    `INSERT INTO agents (id, workspace_id, name, domain) VALUES (gen_random_uuid(), $1, $2, $3) RETURNING id`,
    [workspaceId, spec.name, spec.domain],
  );
  const agentId = a.rows[0].id as string;
  const v = await client.query(
    `INSERT INTO agent_versions (id, workspace_id, agent_id, version_number, spec, spec_hash, platform_policy_version, source)
     VALUES (gen_random_uuid(), $1, $2, 1, $3, $4, 1, 'manual') RETURNING id`,
    [workspaceId, agentId, JSON.stringify(spec), specHash(spec)],
  );
  const versionId = v.rows[0].id as string;
  const c = await client.query(
    `INSERT INTO conversations (id, workspace_id, agent_id, agent_version_id, customer_id, llm_mode)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, 'fake') RETURNING id`,
    [workspaceId, agentId, versionId, customerId],
  );
  const conversationId = c.rows[0].id as string;
  const r = await client.query(
    `INSERT INTO runs (id, workspace_id, agent_id, agent_version_id, conversation_id, acting_customer_id, trigger, llm_mode, provider, model)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'customer_message', 'fake', 'fake', 'fake') RETURNING id`,
    [workspaceId, agentId, versionId, conversationId, customerId],
  );
  return { agentId, versionId, conversationId, runId: r.rows[0].id as string };
}

/** Records a proposed tool call, as the runtime would before executing it. Returns its id and key. */
export async function proposeToolCall(
  client: pg.Client,
  workspaceId: string,
  runId: string,
  stepIndex: number,
  toolName: string,
  args: unknown,
): Promise<{ toolCallId: string; idempotencyKey: string }> {
  const idempotencyKey = `tc:${runId}:${stepIndex}`;
  const r = await client.query(
    `INSERT INTO tool_calls (id, workspace_id, run_id, step_index, tool_name, args, idempotency_key)
     VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6) RETURNING id`,
    [workspaceId, runId, stepIndex, toolName, JSON.stringify(args), idempotencyKey],
  );
  return { toolCallId: r.rows[0].id as string, idempotencyKey };
}
