import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type pg from 'pg';
import { ZodError } from 'zod';
import { AppError } from '../core/errors.js';
import { fakeCompilerModel } from '../core/llm/fake/compile-presets.js';
import type { QuotaLimits } from '../core/llm/quota.js';
import { createDb, type Db } from '../db/client.js';
import { registerSessionLoader } from './auth/guards.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerAgentRoutes } from './routes/agents.js';
import { registerApprovalRoutes } from './routes/approvals.js';
import { registerCompilerRoutes } from './routes/compiler.js';
import { registerConversationRoutes } from './routes/conversations.js';
import { registerDemoRoutes } from './routes/demo.js';
import { registerClientIpDebugRoute } from './routes/debug-client-ip.js';
import { registerFaultRoutes } from './routes/faults.js';
import { registerQuotaRoutes } from './routes/quota.js';
import { registerRunRoutes } from './routes/runs.js';
import { registerToolRoutes } from './routes/tools.js';

/** The built React app: dist/web, next to dist/server where this file lives after the build. */
const DEFAULT_WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

export type AppOptions = {
  pool: pg.Pool;
  logLevel?: string;
  /** Folder with the built SPA. Served only if it exists (in dev, Vite serves the SPA instead). */
  webDir?: string;
  /** Secure cookies need HTTPS: on in production, off for local http and tests. */
  secureCookies?: boolean;
  /**
   * How many reverse-proxy hops in front of us to trust for the client IP (X-Forwarded-For).
   * Never `true`: that would let any client fake its IP with the header and dodge per-IP limits.
   * 0 locally; Render's proxy hop count in production (PLAN P7).
   */
  trustProxyHops?: number;
  /** Wake trigger for the in-process worker (SPEC §10.11). Defaults to a no-op (no worker). */
  wakeWorker?: () => void;
  /** Whether a real AI provider and key are configured. */
  realAiConfigured?: boolean;
  /** Real-AI quota limits (SPEC §12.4); set only when a real provider is configured. */
  quotaLimits?: QuotaLimits;
  /** Salt for demo visitor keys (VISITOR_HASH_SALT). Without it, Try demo is refused. */
  visitorHashSalt?: string;
  /** Extra routes (tests use this to exercise guards). */
  register?: (app: FastifyInstance, db: Db) => void | Promise<void>;
};

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: opts.logLevel ?? 'info',
      // Never log credentials or session cookies (SPEC §21.6).
      redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
    },
    // Trust exactly the first N hops (N = 0: trust none, use the socket address).
    trustProxy: (_address: string, hop: number) => hop < (opts.trustProxyHops ?? 0),
  });
  const db = createDb(opts.pool);

  // The API accepts only application/json (SPEC §19.11). Fastify parses text/plain by default, and a
  // cross-site <form> can send text/plain without a CORS preflight, so that parser is removed.
  app.removeContentTypeParser('text/plain');

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.httpStatus).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: { code: 'VALIDATION_ERROR', message: 'The request is invalid.', details: err.issues },
      });
    }
    // Fastify's own client errors (bad JSON, unsupported media type, body too large) keep their status.
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: { code: 'BAD_REQUEST', message: (err as Error).message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong.' } });
  });

  registerHealthRoutes(app, opts.pool);
  registerSessionLoader(app, db);
  registerAuthRoutes(app, db, { secureCookies: opts.secureCookies ?? false });
  registerToolRoutes(app);
  const wakeWorker = opts.wakeWorker ?? (() => undefined);
  registerConversationRoutes(app, db, { wakeWorker, realAiConfigured: opts.realAiConfigured ?? false });
  registerCompilerRoutes(app, db, {
    // Real-AI compiling arrives with the real provider (phase 3); until then real mode is refused.
    compilerModelFor: (mode) => {
      if (mode === 'fake') return fakeCompilerModel;
      throw new AppError(
        'REAL_AI_NOT_CONFIGURED',
        'Real AI is not configured on this server. Use fake AI mode.',
        409,
      );
    },
  });
  registerAgentRoutes(app, db);
  registerDemoRoutes(app, db, {
    secureCookies: opts.secureCookies ?? false,
    ...(opts.visitorHashSalt ? { visitorHashSalt: opts.visitorHashSalt } : {}),
  });
  registerFaultRoutes(app, db);
  registerQuotaRoutes(app, db, opts.quotaLimits ?? null);
  if (opts.visitorHashSalt) registerClientIpDebugRoute(app, opts.visitorHashSalt);
  registerRunRoutes(app, db, { wakeWorker });
  registerApprovalRoutes(app, db, { wakeWorker });
  await opts.register?.(app, db);

  const webDir = opts.webDir ?? DEFAULT_WEB_DIR;
  const hasWeb = existsSync(join(webDir, 'index.html'));
  if (hasWeb) await app.register(fastifyStatic, { root: webDir });

  app.setNotFoundHandler((req, reply) => {
    // Single-page app: unknown non-API GET paths get index.html so client-side routes work on reload.
    if (hasWeb && req.method === 'GET' && !req.url.startsWith('/api/')) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
  });

  return app;
}
