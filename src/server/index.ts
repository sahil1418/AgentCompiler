import { loadDotEnvIfPresent, loadEnv } from '../config/env.js';
import { AppError } from '../core/errors.js';
import { fakeProvider } from '../core/llm/fake/provider.js';
import { createDb, createPool } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { startWorker, type Worker } from '../worker/index.js';
import { buildApp } from './app.js';

// Startup order (SPEC §21.2): validate env → migrate → start worker → listen.
loadDotEnvIfPresent();
const env = loadEnv();

const pool = createPool(env.DATABASE_URL);
// The worker starts after the app is built; routes reach it through this late-bound wake trigger.
let worker: Worker | null = null;
const app = await buildApp({
  pool,
  wakeWorker: () => worker?.wake(),
  realAiConfigured: false, // phase 3 adds the real provider adapter

  logLevel: env.LOG_LEVEL,
  secureCookies: env.NODE_ENV === 'production',
  trustProxyHops: env.TRUST_PROXY_HOPS,
  visitorHashSalt: env.VISITOR_HASH_SALT,
});

await runMigrations(env.DATABASE_URL_MIGRATIONS, app.log);

if (env.RUN_WORKER_IN_API) {
  worker = startWorker({
    db: createDb(pool),
    log: app.log,
    retryDelaysMs: [1_000, 4_000, 16_000],
    providerFor: (run) => {
      if (run.llmMode === 'fake') return fakeProvider;
      throw new AppError('REAL_AI_NOT_CONFIGURED', 'Real AI is not available yet.', 409);
    },
  });
}

await app.listen({ host: env.HOST, port: env.PORT });

// Render sends SIGTERM before stopping an instance (deploys, and when a free instance goes to sleep).
// Shut down in reverse order. worker.stop() finishes or gives up the current step's lease (SPEC §10.5).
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
