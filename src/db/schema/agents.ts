import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  foreignKey,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { uuidv7 } from '../../core/ids.js';
import { users, workspaces } from './identity.js';

/* Agents, compile sessions and immutable versions (SPEC §16.2). */

const workspaceId = () =>
  uuid('workspace_id')
    .notNull()
    .references(() => workspaces.id, { onDelete: 'cascade' });
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const llmModeCheck = (col: unknown) => sql`${col} IN ('real', 'fake')`;

/** The only mutable agent row: which version is active. */
export const agents = pgTable(
  'agents',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    name: text('name').notNull(),
    domain: text('domain').notNull(),
    activeVersionId: uuid('active_version_id'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('agents_ws_id').on(t.workspaceId, t.id),
    check('agents_domain_check', sql`${t.domain} IN ('customer_support', 'inventory')`),
    // agents_active_version_fk (workspace_id, id, active_version_id) → agent_versions is added in
    // migrations/0005_runtime_triggers.sql: the two tables reference each other, which Drizzle's
    // types can't express.
  ],
);

export const compileSessions = pgTable(
  'compile_sessions',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    agentId: uuid('agent_id'),
    domain: text('domain').notNull(),
    status: text('status').notNull().default('open'),
    llmMode: text('llm_mode').notNull(),
    /** Every exchange: the builder's text, the model's raw and parsed output, questions and answers. */
    exchanges: jsonb('exchanges').$type<unknown[]>().notNull().default([]),
    draftSpec: jsonb('draft_spec'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('compile_sessions_ws_id').on(t.workspaceId, t.id),
    foreignKey({
      name: 'compile_sessions_agent_fk',
      columns: [t.workspaceId, t.agentId],
      foreignColumns: [agents.workspaceId, agents.id],
    }).onDelete('cascade'),
    check('compile_sessions_status_check', sql`${t.status} IN ('open', 'saved', 'abandoned')`),
    check('compile_sessions_llm_mode_check', llmModeCheck(t.llmMode)),
  ],
);

/** Immutable (trigger + no UPDATE/DELETE grant). A changed spec is a new version. */
export const agentVersions = pgTable(
  'agent_versions',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: workspaceId(),
    agentId: uuid('agent_id').notNull(),
    versionNumber: integer('version_number').notNull(),
    spec: jsonb('spec').notNull(),
    specHash: text('spec_hash').notNull(),
    platformPolicyVersion: integer('platform_policy_version').notNull(),
    source: text('source').notNull(),
    parentVersionId: uuid('parent_version_id'),
    originVersionId: uuid('origin_version_id'),
    compileSessionId: uuid('compile_session_id'),
    llmMode: text('llm_mode'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique('agent_versions_ws_id').on(t.workspaceId, t.id),
    unique('agent_versions_ws_agent_id').on(t.workspaceId, t.agentId, t.id),
    unique('agent_versions_number').on(t.agentId, t.versionNumber),
    // Prevents: saving the same spec twice as two versions of one agent.
    unique('agent_versions_hash').on(t.agentId, t.specHash),
    foreignKey({
      name: 'agent_versions_agent_fk',
      columns: [t.workspaceId, t.agentId],
      foreignColumns: [agents.workspaceId, agents.id],
    }).onDelete('cascade'),
    check(
      'agent_versions_source_check',
      sql`${t.source} IN ('compiler', 'manual', 'improver', 'eval_copy', 'demo_seed')`,
    ),
    check('agent_versions_number_positive', sql`${t.versionNumber} > 0`),
  ],
);

/** Append-only history of activations, promotions and rollbacks. */
export const agentVersionEvents = pgTable(
  'agent_version_events',
  {
    id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
    workspaceId: workspaceId(),
    agentId: uuid('agent_id').notNull(),
    versionId: uuid('version_id').notNull(),
    action: text('action').notNull(),
    reason: text('reason'),
    gateResult: jsonb('gate_result'),
    actorId: uuid('actor_id'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      name: 'agent_version_events_version_fk',
      columns: [t.workspaceId, t.agentId, t.versionId],
      foreignColumns: [agentVersions.workspaceId, agentVersions.agentId, agentVersions.id],
    }).onDelete('cascade'),
    check(
      'agent_version_events_action_check',
      sql`${t.action} IN ('activated', 'promoted', 'rolled_back', 'rejected')`,
    ),
  ],
);
