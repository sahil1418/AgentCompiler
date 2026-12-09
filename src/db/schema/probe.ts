import { bigint, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Exists to prove on every environment (local, CI, Neon) that migrations run, that the app can write
 * and read through its own role, and that the app role can be denied UPDATE and DELETE on a table
 * (SPEC §16.7, D19). The grants live in apply_app_grants() (migrations/0001_app_grants.sql and later).
 */
export const privilegeProbe = pgTable('privilege_probe', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  note: text('note').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
