/**
 * The PostgreSQL error behind an exception, whether it came from pg directly or wrapped by Drizzle
 * (DrizzleQueryError keeps the pg error in `cause`). Used to recognise constraint violations and
 * retryable failures by their SQLSTATE code, never by message text.
 */
export type PgErrorInfo = { code: string; constraint?: string };

export function pgErrorOf(err: unknown): PgErrorInfo | null {
  let e: unknown = err;
  for (let depth = 0; depth < 5 && e && typeof e === 'object'; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) {
      const constraint = (e as { constraint?: unknown }).constraint;
      return { code, constraint: typeof constraint === 'string' ? constraint : undefined };
    }
    e = (e as { cause?: unknown }).cause;
  }
  return null;
}
