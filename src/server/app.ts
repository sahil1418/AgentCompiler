import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type pg from 'pg';
import { AppError } from '../core/errors.js';
import { registerHealthRoutes } from './routes/health.js';

/** The built React app: dist/web, next to dist/server where this file lives after the build. */
const DEFAULT_WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

export type AppOptions = {
  pool: pg.Pool;
  logLevel?: string;
  /** Folder with the built SPA. Served only if it exists (in dev, Vite serves the SPA instead). */
  webDir?: string;
};

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: opts.logLevel ?? 'info',
      // Never log credentials or session cookies (SPEC §21.6).
      redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
    },
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.httpStatus).send({ error: { code: err.code, message: err.message } });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong.' } });
  });

  registerHealthRoutes(app, opts.pool);

  const webDir = opts.webDir ?? DEFAULT_WEB_DIR;
  if (existsSync(join(webDir, 'index.html'))) {
    await app.register(fastifyStatic, { root: webDir });
    // Single-page app: unknown non-API GET paths get index.html so client-side routes work on reload.
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found.' } });
    });
  }

  return app;
}
