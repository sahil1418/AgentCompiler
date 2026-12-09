import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { uuidv7 } from '../../core/ids.js';
import { agentVersions } from './agents.js';
import { users, workspaces } from './identity.js';
import { customers } from './support.js';

/* Runtime tables (SPEC §16.3). Every cross-table reference includes workspace_id (D5). */

const workspaceId = () =>
  uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' });
const ts = (name: string) => timestamp(name, { withTimezone: true });
const createdAt = () => ts('created_at').notNull().defaultNow();

export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    agentId: uuid('agent_id').notNull(),
    agentVersionId: uuid('agent_version_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    // Fixed when the conversation starts (SPEC §12.5): a conversation never mixes real and fake AI.
    llmMode: text('llm_mode').notNull(),
    status: text('status').notNull().default('open'),
    createdByUserId: uuid('created_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('conversations_ws_id').on(t.workspaceId, t.id),
    foreignKey({
      name: 'conversations_version_fk',
      columns: [t.workspaceId, t.agentId, t.agentVersionId],
      foreignColumns: [agentVersions.workspaceId, agentVersions.agentId, agentVersions.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'conversations_customer_fk',
      columns: [t.workspaceId, t.customerId],
      foreignColumns: [customers.workspaceId, customers.id],
    }).onDelete('cascade'),
    check('conversations_llm_mode_check', sql`${t.llmMode} IN ('real', 'fake')`),
    check('conversations_status_check', sql`${t.status} IN ('open', 'needs_human', 'closed')`),
  ],
);

export const runs = pgTable(
  'runs',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    agentId: uuid('agent_id').notNull(),
    agentVersionId: uuid('agent_version_id').notNull(),
    conversationId: uuid('conversation_id'),
    actingCustomerId: uuid('acting_customer_id'),
    startedByUserId: uuid('started_by_user_id').references(() => users.id, { onDelete: 'set null' }),
    trigger: text('trigger').notNull(),
    status: text('status').notNull().default('queued'),
    outcome: text('outcome'),
    failureReason: text('failure_reason'),
    llmMode: text('llm_mode').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    leaseOwner: text('lease_owner'),
    leaseToken: integer('lease_token').notNull().default(0),
    leaseExpiresAt: ts('lease_expires_at'),
    // Counts only reclaims after an expired lease (A2), never normal re-queues.
    reclaimCount: integer('reclaim_count').notNull().default(0),
    nextAttemptAt: ts('next_attempt_at').notNull().defaultNow(),
    cancelRequested: boolean('cancel_requested').notNull().default(false),
    stepCount: integer('step_count').notNull().default(0),
    toolCallCount: integer('tool_call_count').notNull().default(0),
    denialStreak: integer('denial_streak').notNull().default(0),
    activeMs: bigint('active_ms', { mode: 'number' }).notNull().default(0),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    createdAt: createdAt(),
    startedAt: ts('started_at'),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    unique('runs_ws_id').on(t.workspaceId, t.id),
    // Prevents: a run executing a version from another workspace (SPEC §9.4).
    foreignKey({
      name: 'runs_version_fk',
      columns: [t.workspaceId, t.agentId, t.agentVersionId],
      foreignColumns: [agentVersions.workspaceId, agentVersions.agentId, agentVersions.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'runs_conversation_fk',
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'runs_customer_fk',
      columns: [t.workspaceId, t.actingCustomerId],
      foreignColumns: [customers.workspaceId, customers.id],
    }).onDelete('cascade'),
    check(
      'runs_status_check',
      sql`${t.status} IN ('queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled')`,
    ),
    check('runs_trigger_check', sql`${t.trigger} IN ('customer_message', 'manual', 'eval')`),
    check('runs_llm_mode_check', sql`${t.llmMode} IN ('real', 'fake')`),
    // Prevents: a "running" run that no worker can be fenced against.
    check('runs_running_has_lease', sql`${t.status} <> 'running' OR ${t.leaseExpiresAt} IS NOT NULL`),
  ],
);

export const runSteps = pgTable(
  'run_steps',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    runId: uuid('run_id').notNull(),
    stepIndex: integer('step_index').notNull(),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    llmRequest: jsonb('llm_request'),
    llmRawResponse: jsonb('llm_raw_response'),
    llmNormalized: jsonb('llm_normalized'),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    error: jsonb('error'),
    startedAt: ts('started_at').notNull().defaultNow(),
    finishedAt: ts('finished_at'),
  },
  (t) => [
    // Prevents: two workers (or a retry) recording the same step twice.
    unique('run_steps_run_step').on(t.runId, t.stepIndex),
    foreignKey({
      name: 'run_steps_run_fk',
      columns: [t.workspaceId, t.runId],
      foreignColumns: [runs.workspaceId, runs.id],
    }).onDelete('cascade'),
    check('run_steps_kind_check', sql`${t.kind} IN ('llm', 'tool')`),
  ],
);

export const toolCalls = pgTable(
  'tool_calls',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    runId: uuid('run_id').notNull(),
    stepIndex: integer('step_index').notNull(),
    // 0 is the executed call; > 0 only for extra calls recorded as 'skipped' (one tool per step, D3).
    callIndex: integer('call_index').notNull().default(0),
    toolName: text('tool_name').notNull(),
    providerCallId: text('provider_call_id'),
    args: jsonb('args').notNull(),
    // 'tc:<run_id>:<step_index>' for the executed call only. Prevents a retry executing it twice.
    idempotencyKey: text('idempotency_key').unique(),
    status: text('status').notNull().default('proposed'),
    policyDecision: jsonb('policy_decision'),
    attempts: integer('attempts').notNull().default(0),
    result: jsonb('result'),
    error: jsonb('error'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('tool_calls_ws_id').on(t.workspaceId, t.id),
    unique('tool_calls_run_step_call').on(t.runId, t.stepIndex, t.callIndex),
    foreignKey({
      name: 'tool_calls_run_fk',
      columns: [t.workspaceId, t.runId],
      foreignColumns: [runs.workspaceId, runs.id],
    }).onDelete('cascade'),
    check(
      'tool_calls_status_check',
      sql`${t.status} IN ('proposed', 'skipped', 'denied', 'awaiting_approval', 'succeeded', 'failed_retryable', 'failed', 'rejected', 'expired')`,
    ),
    check('tool_calls_skipped_only_extra', sql`(${t.callIndex} = 0) = (${t.status} <> 'skipped')`),
  ],
);

export const approvals = pgTable(
  'approvals',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    runId: uuid('run_id').notNull(),
    // One approval per tool call: an approval can't be reused for another call.
    toolCallId: uuid('tool_call_id').notNull().unique(),
    requestedArgs: jsonb('requested_args').notNull(),
    amountPaise: integer('amount_paise'),
    summary: text('summary').notNull(),
    status: text('status').notNull().default('pending'),
    decidedBy: uuid('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: ts('decided_at'),
    note: text('note'),
    expiresAt: ts('expires_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'approvals_run_fk',
      columns: [t.workspaceId, t.runId],
      foreignColumns: [runs.workspaceId, runs.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'approvals_tool_call_fk',
      columns: [t.workspaceId, t.toolCallId],
      foreignColumns: [toolCalls.workspaceId, toolCalls.id],
    }).onDelete('cascade'),
    check(
      'approvals_status_check',
      sql`${t.status} IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')`,
    ),
    check('approvals_decided_consistent', sql`(${t.status} = 'pending') = (${t.decidedAt} IS NULL)`),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    conversationId: uuid('conversation_id').notNull(),
    role: text('role').notNull(),
    content: text('content').notNull(),
    runId: uuid('run_id'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'messages_conversation_fk',
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete('cascade'),
    foreignKey({
      name: 'messages_run_fk',
      columns: [t.workspaceId, t.runId],
      foreignColumns: [runs.workspaceId, runs.id],
    }).onDelete('cascade'),
    check('messages_role_check', sql`${t.role} IN ('customer', 'agent', 'system')`),
    // Prevents: a retried or duplicated run posting its final reply (or holding message) twice.
    uniqueIndex('messages_one_agent_reply_per_run')
      .on(t.runId)
      .where(sql`${t.role} = 'agent'`),
    uniqueIndex('messages_one_system_message_per_run')
      .on(t.runId)
      .where(sql`${t.role} = 'system'`),
  ],
);

export const ticketNotes = pgTable(
  'ticket_notes',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    conversationId: uuid('conversation_id').notNull(),
    body: text('body').notNull(),
    // One note per executed tool call, so a retry can't add it twice.
    idempotencyKey: text('idempotency_key').notNull().unique(),
    createdByRunId: uuid('created_by_run_id'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'ticket_notes_conversation_fk',
      columns: [t.workspaceId, t.conversationId],
      foreignColumns: [conversations.workspaceId, conversations.id],
    }).onDelete('cascade'),
    check('ticket_notes_length', sql`char_length(${t.body}) BETWEEN 1 AND 2000`),
  ],
);

export const faultInjections = pgTable(
  'fault_injections',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    toolName: text('tool_name').notNull(),
    remaining: integer('remaining').notNull(),
    errorCode: text('error_code').notNull().default('TRANSIENT'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [check('fault_injections_remaining', sql`${t.remaining} >= 0`)],
);
