import pg from 'pg';
import { databaseUrl, describeTarget, loadScriptEnv } from '../src/config/script-env.js';

/**
 * `npm run db:verify-roles` (local) or `npm run db:neon:verify-roles` (.env.neon): proves on a real database that the app role is restricted (D19).
 * Connects as app_user via DATABASE_URL and checks that it can SELECT and INSERT on privilege_probe
 * but that UPDATE and DELETE are refused with "permission denied" (SQLSTATE 42501).
 * The probe row it inserts stays; the table is append-only for the app by design.
 */
const target = loadScriptEnv();
const appUrl = databaseUrl('DATABASE_URL', target);
console.log(`Target: ${describeTarget(target)}`);

const client = new pg.Client({ connectionString: appUrl });
await client.connect();
let failures = 0;

async function expectAllowed(label: string, sql: string): Promise<void> {
  try {
    await client.query(sql);
    console.log(`OK    ${label} is allowed`);
  } catch (err) {
    failures++;
    console.log(`FAIL  ${label} should be allowed: ${(err as Error).message}`);
  }
}

async function expectDenied(label: string, sql: string): Promise<void> {
  try {
    await client.query(sql);
    failures++;
    console.log(`FAIL  ${label} should be denied but succeeded`);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === '42501') console.log(`OK    ${label} is denied (permission denied)`);
    else {
      failures++;
      console.log(`FAIL  ${label} failed for another reason: ${(err as Error).message}`);
    }
  }
}

try {
  const { rows } = await client.query<{ current_user: string }>('SELECT current_user');
  console.log(`Connected as ${rows[0]?.current_user}`);
  await expectAllowed('SELECT', 'SELECT count(*) FROM privilege_probe');
  await expectAllowed('INSERT', "INSERT INTO privilege_probe (note) VALUES ('verify-roles')");
  await expectDenied('UPDATE', "UPDATE privilege_probe SET note = 'changed'");
  await expectDenied('DELETE', 'DELETE FROM privilege_probe');
} finally {
  await client.end();
}

if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log('All role checks passed.');
