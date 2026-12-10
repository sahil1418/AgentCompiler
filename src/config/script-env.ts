import { existsSync } from 'node:fs';

/**
 * Environment for the one-off database scripts (migrate, create-app-role, verify-roles).
 *
 * - Default: reads .env (your local database) and refuses any Neon URL.
 * - With --target=neon (the db:neon:* npm scripts): reads ONLY .env.neon, which must exist,
 *   and every URL must be a Neon direct endpoint (not the -pooler one).
 *
 * So a script can't reach the wrong database by accident. Values are never printed.
 */
export type ScriptTarget = 'local' | 'neon';

export function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

export function loadScriptEnv(argv: readonly string[] = process.argv): ScriptTarget {
  // A flag of our own: --env-file would be taken by Node (through tsx) as its own option.
  const arg = argv.find((a) => a.startsWith('--target='));
  if (!arg) {
    if (existsSync('.env')) process.loadEnvFile('.env');
    return 'local';
  }
  if (arg !== '--target=neon') fail('Only --target=neon is supported.');
  if (!existsSync('.env.neon'))
    fail('.env.neon not found. Copy .env.neon.example to .env.neon and fill it in.');
  process.loadEnvFile('.env.neon');
  return 'neon';
}

/** Why a URL doesn't fit the target, or null if it does. Never includes the URL itself. */
export function urlProblem(name: string, url: string | undefined, target: ScriptTarget): string | null {
  const file = target === 'neon' ? '.env.neon' : '.env';
  if (!url) return `Set ${name} in ${file} first.`;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    // Node's URL error would include the whole string, password included.
    return `${name} in ${file} is not a valid URL (value not shown).`;
  }
  const isNeon = host.endsWith('.neon.tech');
  if (target === 'neon') {
    if (!isNeon) return `${name} in .env.neon is not a Neon host.`;
    if (host.includes('-pooler')) {
      return `${name} uses Neon's pooled endpoint. Use the direct one: turn "Connection pooling" off (the host has no "-pooler").`;
    }
  } else if (isNeon) {
    return `${name} in .env points at Neon. .env is for your local database; use the db:neon:* scripts for Neon.`;
  }
  return null;
}

/** Reads a required URL variable and checks it matches the target. Exits with a message otherwise. */
export function databaseUrl(name: string, target: ScriptTarget): string {
  const url = process.env[name];
  const problem = urlProblem(name, url, target);
  if (problem || !url) fail(problem ?? `Set ${name} first.`);
  return url;
}

export function describeTarget(target: ScriptTarget): string {
  return target === 'neon' ? 'Neon (direct endpoint, from .env.neon)' : 'local database (from .env)';
}
