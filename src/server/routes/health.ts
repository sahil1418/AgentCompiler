import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { expectedMigrationCount } from '../../db/migrate.js';

/**
 * /healthz: is the process up? It must NEVER touch the database (SPEC §10.11). Render's health check
 * calls it, and a DB query here would keep Neon awake and burn the free compute-hours.
 *
 * /readyz: can we serve real requests? Checks the database is reachable and migrations are current.
 * Nothing polls it automatically; it's for humans and the deploy check.
 */
export function registerHealthRoutes(app: FastifyInstance, pool: pg.Pool): void {
  app.get('/healthz', async () => ({ status: 'ok' }));

  app.get('/readyz', async (_req, reply) => {
    try {
      const { rows } = await pool.query<{ applied: string }>(
        'SELECT count(*)::text AS applied FROM drizzle.__drizzle_migrations',
      );
      const applied = Number(rows[0]?.applied ?? 0);
      const expected = expectedMigrationCount();
      if (applied < expected) {
        return reply.code(503).send({ status: 'not_ready', reason: 'migrations_pending', applied, expected });
      }
      return { status: 'ready', migrations: applied };
    } catch (err) {
      // Log the detail server-side; don't leak connection details to the caller.
      _req.log.warn({ err }, 'readiness check failed');
      return reply.code(503).send({ status: 'not_ready', reason: 'database_unreachable' });
    }
  });
}
