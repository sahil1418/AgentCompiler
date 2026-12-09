import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { uuidv7 } from '../../core/ids.js';

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/** A tenant (SPEC §3). Demo and sandbox workspaces expire and are deleted by cleanup. */
export const workspaces = pgTable(
  'workspaces',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    name: text('name').notNull(),
    kind: text('kind').notNull().default('standard'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    // Demo only: who created it, for per-visitor limits (filled in phase 7).
    visitorKey: text('visitor_key'),
    createdAt: createdAt(),
  },
  (t) => [check('workspaces_kind_check', sql`${t.kind} IN ('standard', 'demo', 'eval_sandbox')`)],
);

/**
 * Platform users. Demo users have no password and belong to exactly one demo workspace (SPEC §9.8):
 * the CHECK makes "has a password" and "is a demo user" mutually exclusive.
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().$defaultFn(uuidv7),
    email: text('email').notNull().unique(),
    passwordHash: text('password_hash'),
    name: text('name').notNull(),
    demoWorkspaceId: uuid('demo_workspace_id').references(() => workspaces.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [
    check('users_email_lowercase', sql`${t.email} = lower(${t.email})`),
    check('users_demo_xor_password', sql`(${t.demoWorkspaceId} IS NULL) = (${t.passwordHash} IS NOT NULL)`),
  ],
);

export const memberships = pgTable(
  'memberships',
  {
    workspaceId: uuid('workspace_id')
      .notNull()
      .references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.workspaceId, t.userId, t.role] }),
    check('memberships_role_check', sql`${t.role} IN ('builder', 'approver', 'admin')`),
  ],
);

/** Login sessions. `id` is an HMAC of the cookie token, so a leaked table doesn't leak usable sessions. */
export const sessions = pgTable('sessions', {
  id: text('id').primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

/**
 * Append-only audit log (SPEC §16.1). A trigger rejects UPDATE, DELETE and TRUNCATE, and the app role
 * has no such grants. No foreign key on workspace_id: deleting an expired demo workspace must not
 * try to delete its audit entries.
 */
export const auditLog = pgTable('audit_log', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  workspaceId: uuid('workspace_id'),
  actorType: text('actor_type').notNull(),
  actorId: text('actor_id'),
  action: text('action').notNull(),
  targetType: text('target_type'),
  targetId: text('target_id'),
  details: jsonb('details').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
});

/** Fixed-window counters for login and demo-creation rate limits (SPEC §17). */
export const rateLimits = pgTable(
  'rate_limits',
  {
    bucket: text('bucket').notNull(),
    key: text('key').notNull(),
    windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
    count: integer('count').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.bucket, t.key, t.windowStart] })],
);
