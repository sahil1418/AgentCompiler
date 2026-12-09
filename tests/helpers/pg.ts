import pg from 'pg';
import { expect } from 'vitest';
import { pgErrorOf } from '../../src/db/errors.js';

/** Runs `fn` in a transaction that is always rolled back, so each assertion starts from the same data. */
export async function inRolledBackTx<T>(client: pg.Client, fn: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    return await fn();
  } finally {
    await client.query('ROLLBACK');
  }
}

/** Asserts that `fn` fails with the given SQLSTATE (and constraint name, if given). */
export async function expectPgError(
  fn: () => Promise<unknown>,
  code: string,
  constraint?: string,
): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, 'expected a database error').toBeDefined();
  // Unwraps Drizzle's DrizzleQueryError, which keeps the pg error in `cause`.
  const info = pgErrorOf(caught);
  expect(info, `not a database error: ${String(caught)}`).not.toBeNull();
  expect(info).toMatchObject(constraint ? { code, constraint } : { code });
}
