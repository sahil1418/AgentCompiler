import { loadDotEnvIfPresent, loadEnv } from '../config/env.js';
import { AppError } from '../core/errors.js';
import { fakeProvider } from '../core/llm/fake/provider.js';
import { createRealAi } from '../core/llm/real.js';
import { createDb, createPool } from '../db/client.js';
import { runMigrations } from '../db/migrate.js';
import { startWorker, type Worker } from '../worker/index.js';
import { buildApp } from './app.js';

// Startup order (SPEC §21.2): validate env → migrate → start worker → listen.
loadDotEnvIfPresent();
const env = loadEnv();

const pool = createPool(env.DATABASE_URL);
// Real AI only when LLM_PROVIDER and its key are set; fake mode never depends on it (SPEC §12.1).
const realAi = createRealAi(env);
// The worker starts after the app is built; routes reach it through this late-bound wake trigger.
let worker: Worker | null = null;
const app = await buildApp({
  pool,
  wakeWorker: () => worker?.wake(),
  realAi,

  logLevel: env.LOG_LEVEL,
  secureCookies: env.NODE_ENV === 'production',
  trustProxyHops: env.TRUST_PROXY_HOPS,
  visitorHashSalt: env.VISITOR_HASH_SALT,
});

await runMigrations(env.DATABASE_URL_MIGRATIONS, app.log);

if (env.RUN_WORKER_IN_API) {
  const db = createDb(pool);
  worker = startWorker({
    db,
    log: app.log,
    retryDelaysMs: [1_000, 4_000, 16_000],
    providerFor: (run) => {
      if (run.llmMode === 'fake') return fakeProvider;
      if (!realAi)
        throw new AppError('REAL_AI_NOT_CONFIGURED', 'Real AI is not configured on this server.', 409);
      return realAi.agentProvider(db, run.workspaceId, run.id);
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
  // If closing ever hangs (a lingering connection, a stuck query), exit anyway: a process that has
  // stopped listening but is still alive can leave the platform routing requests to a dead instance.
  setTimeout(() => {
    app.log.error('shutdown took over 10 s; exiting anyway');
    process.exit(1);
  }, 10_000).unref();
  try {
    await worker?.stop();
    await app.close();
    await pool.end();
    app.log.info('shutdown complete');
  } finally {
    process.exit(0);
  }
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
