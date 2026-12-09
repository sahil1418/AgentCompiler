import { and, asc, eq, sql } from 'drizzle-orm';
import type { Tx } from '../../core/tools/types.js';
import {
  agentVersions,
  approvals,
  conversations,
  messages,
  runs,
  runSteps,
  toolCalls,
} from '../schema/index.js';

/** Runtime reads, always scoped by workspace (CLAUDE.md: tenant queries need workspaceId). */
export type RunRow = typeof runs.$inferSelect;
export type ToolCallRow = typeof toolCalls.$inferSelect;
export type RunStepRow = typeof runSteps.$inferSelect;
export type ApprovalRow = typeof approvals.$inferSelect;

export async function loadRun(db: Tx, workspaceId: string, runId: string): Promise<RunRow | null> {
  const [row] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.workspaceId, workspaceId), eq(runs.id, runId)));
  return row ?? null;
}

export async function loadVersionSpec(db: Tx, workspaceId: string, versionId: string): Promise<unknown> {
  const [row] = await db
    .select({ spec: agentVersions.spec })
    .from(agentVersions)
    .where(and(eq(agentVersions.workspaceId, workspaceId), eq(agentVersions.id, versionId)));
  return row?.spec ?? null;
}

export async function loadRunSteps(db: Tx, workspaceId: string, runId: string): Promise<RunStepRow[]> {
  return db
    .select()
    .from(runSteps)
    .where(and(eq(runSteps.workspaceId, workspaceId), eq(runSteps.runId, runId)))
    .orderBy(asc(runSteps.stepIndex));
}

export async function loadToolCalls(db: Tx, workspaceId: string, runId: string): Promise<ToolCallRow[]> {
  return db
    .select()
    .from(toolCalls)
    .where(and(eq(toolCalls.workspaceId, workspaceId), eq(toolCalls.runId, runId)))
    .orderBy(asc(toolCalls.stepIndex), asc(toolCalls.callIndex));
}

export async function loadApprovalForToolCall(
  db: Tx,
  workspaceId: string,
  toolCallId: string,
): Promise<ApprovalRow | null> {
  const [row] = await db
    .select()
    .from(approvals)
    .where(and(eq(approvals.workspaceId, workspaceId), eq(approvals.toolCallId, toolCallId)));
  return row ?? null;
}

export async function loadConversation(db: Tx, workspaceId: string, conversationId: string) {
  const [row] = await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.workspaceId, workspaceId), eq(conversations.id, conversationId)));
  return row ?? null;
}

/** Customer and agent messages of a conversation, oldest first (system notices are for people only). */
export async function loadConversationMessages(db: Tx, workspaceId: string, conversationId: string) {
  return db
    .select()
    .from(messages)
    .where(and(eq(messages.workspaceId, workspaceId), eq(messages.conversationId, conversationId)))
    .orderBy(asc(messages.createdAt), asc(messages.id));
}

/**
 * Posts a system notice for a run (holding message, quota message). At most one per run (partial
 * unique index); a second attempt, e.g. after a crash and retry, is a no-op rather than a duplicate.
 */
export async function postSystemMessage(
  db: Tx,
  workspaceId: string,
  conversationId: string,
  runId: string,
  content: string,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO messages (id, workspace_id, conversation_id, role, content, run_id)
    VALUES (gen_random_uuid(), ${workspaceId}, ${conversationId}, 'system', ${content}, ${runId})
    ON CONFLICT (run_id) WHERE role = 'system' DO NOTHING`);
}
