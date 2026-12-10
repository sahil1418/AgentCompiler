import pg from 'pg';
import { databaseUrl, describeTarget, fail, loadScriptEnv } from '../src/config/script-env.js';

/**
 * `npm run db:create-app-role` (local, .env) or `npm run db:neon:create-app-role` (.env.neon):
 * one-off setup on a database.
 * Creates the restricted `app_user` role, or updates its password if it exists,
 * then applies the app grants (SPEC §16.7, D19).
 *
 * Reads DATABASE_URL_MIGRATIONS (owner role, direct endpoint) and APP_USER_PASSWORD.
 * Neon requires a strong password (about 60 bits of entropy). Generate one with:
 *   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
 */
const target = loadScriptEnv();
const ownerUrl = databaseUrl('DATABASE_URL_MIGRATIONS', target);
const password = process.env.APP_USER_PASSWORD;
if (!password) fail(`Set APP_USER_PASSWORD in ${target === 'neon' ? '.env.neon' : '.env'} first.`);
console.log(`Target: ${describeTarget(target)}`);

const client = new pg.Client({ connectionString: ownerUrl });
await client.connect();
try {
  // DDL can't take bind parameters, so the password is escaped as a literal by the driver.
  const literal = client.escapeLiteral(password);
  const { rowCount } = await client.query("SELECT 1 FROM pg_roles WHERE rolname = 'app_user'");
  if (rowCount === 0) {
    await client.query(`CREATE ROLE app_user WITH LOGIN PASSWORD ${literal}`);
    console.log('Created role app_user.');
  } else {
    await client.query(`ALTER ROLE app_user WITH LOGIN PASSWORD ${literal}`);
    console.log('Role app_user already existed; password updated.');
  }

  const { rowCount: fnExists } = await client.query(
    "SELECT 1 FROM pg_proc WHERE proname = 'apply_app_grants'",
  );
  if (fnExists) {
    await client.query('SELECT apply_app_grants()');
    console.log('Applied app grants.');
  } else {
    console.log('Migrations have not run yet; grants will be applied by the first migration.');
  }
} finally {
  await client.end();
}
