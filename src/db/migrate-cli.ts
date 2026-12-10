import { databaseUrl, describeTarget, loadScriptEnv } from '../config/script-env.js';
import { runMigrations } from './migrate.js';

// `npm run db:migrate` (local, .env) or `npm run db:neon:migrate` (.env.neon): applies migrations by
// hand. The app also does this at startup. Only needs the owner connection string.
const target = loadScriptEnv();
const url = databaseUrl('DATABASE_URL_MIGRATIONS', target);
console.log(`Target: ${describeTarget(target)}`);
await runMigrations(url, { info: (m) => console.log(m) });
