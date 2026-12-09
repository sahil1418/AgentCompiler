import { loadDotEnvIfPresent } from '../config/env.js';
import { runMigrations } from './migrate.js';

// `npm run db:migrate`: applies migrations by hand. The app also does this at startup.
// Only needs the owner connection string, so it doesn't validate the full environment.
loadDotEnvIfPresent();
const url = process.env.DATABASE_URL_MIGRATIONS;
if (!url) {
  console.error('DATABASE_URL_MIGRATIONS is not set (see .env.example).');
  process.exit(1);
}
await runMigrations(url, { info: (m) => console.log(m) });
