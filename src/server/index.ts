import { loadDotEnvIfPresent, loadEnv } from '../config/env.js';
import { createPool } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { startWorker, type Worker } from '../worker/index.js';
import { buildApp } from './app.js';

// Startup order (SPEC §21.2): validate env → migrate → start worker → listen.
loadDotEnvIfPresent();
const env = loadEnv();

const pool = createPool(env.DATABASE_URL);
const app = await buildApp({
  pool,
  logLevel: env.LOG_LEVEL,
  secureCookies: env.NODE_ENV === 'production',
  trustProxyHops: env.TRUST_PROXY_HOPS,
});

await runMigrations(env.DATABASE_URL_MIGRATIONS, app.log);

const worker: Worker | null = env.RUN_WORKER_IN_API ? startWorker(app.log) : null;

await app.listen({ host: env.HOST, port: env.PORT });

// Render sends SIGTERM before stopping an instance (deploys, and when a free instance goes to sleep).
// Shut down in reverse order. From phase 5 on, worker.stop() also releases held leases (SPEC §10.5).
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info(`${signal} received, shutting down`);
  try {
    await worker?.stop();
    await app.close();
    await pool.end();
  } finally {
    process.exit(0);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
