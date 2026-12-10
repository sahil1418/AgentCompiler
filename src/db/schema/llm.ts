import { sql } from 'drizzle-orm';
import { bigint, check, integer, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '../../core/ids.js';
import { workspaces } from './identity.js';

const ts = (name: string) => timestamp(name, { withTimezone: true });

/**
 * Real-AI usage counters (SPEC §12.4). One row per scope and window. Keyed by text, not by foreign key,
 * so a demo visitor's daily usage survives the deletion of their demo workspace.
 */
export const llmQuotaWindows = pgTable(
  'llm_quota_windows',
  {
    scope: text('scope').notNull(),
    scopeKey: text('scope_key').notNull(),
    windowKind: text('window_kind').notNull(),
    windowStart: ts('window_start').notNull(),
    requests: integer('requests').notNull().default(0),
    tokens: bigint('tokens', { mode: 'number' }).notNull().default(0),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.scopeKey, t.windowKind, t.windowStart] }),
    check('llm_quota_windows_scope', sql`${t.scope} IN ('app', 'workspace', 'visitor')`),
    check('llm_quota_windows_kind', sql`${t.windowKind} IN ('minute', 'day')`),
    check('llm_quota_windows_nonneg', sql`${t.requests} >= 0 AND ${t.tokens} >= 0`),
  ],
);

/** One row per real AI attempt, retries included: reserved first, then settled to actual usage. */
export const llmCalls = pgTable(
  'llm_calls',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    runId: uuid('run_id'),
    purpose: text('purpose').notNull(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    status: text('status').notNull().default('reserved'),
    reservedTokens: integer('reserved_tokens').notNull(),
    inputTokens: integer('input_tokens'),
    outputTokens: integer('output_tokens'),
    errorCode: text('error_code'),
    // The windows this attempt was counted in, so settlement adjusts exactly those rows.
    dayStart: ts('day_start').notNull(),
    visitorKey: text('visitor_key'),
    createdAt: ts('created_at').notNull().defaultNow(),
    settledAt: ts('settled_at'),
  },
  (t) => [check('llm_calls_status', sql`${t.status} IN ('reserved', 'succeeded', 'failed')`)],
);
