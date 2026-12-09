import pg from 'pg';
import { loadDotEnvIfPresent } from '../src/config/env.js';

/**
 * `npm run db:create-app-role`: one-off setup on a database (Neon or local).
 * Creates the restricted `app_user` role, or updates its password if it exists,
 * then applies the app grants (SPEC §16.7, D19).
 *
 * Reads from .env: DATABASE_URL_MIGRATIONS (owner role, direct endpoint) and APP_USER_PASSWORD.
 * Neon requires a strong password (about 60 bits of entropy). Generate one with:
 *   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
 */
loadDotEnvIfPresent();
const ownerUrl = process.env.DATABASE_URL_MIGRATIONS;
const password = process.env.APP_USER_PASSWORD;
if (!ownerUrl || !password) {
  console.error('Set DATABASE_URL_MIGRATIONS and APP_USER_PASSWORD in .env first.');
  process.exit(1);
}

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
