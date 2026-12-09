import { and, desc, eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../core/errors.js';
import type { Db } from '../../db/client.js';
import { loadRun, loadRunSteps, loadToolCalls } from '../../db/repos/runtime.js';
import { approvals, runs } from '../../db/schema/index.js';
import { requireWorkspaceRole, type Role } from '../auth/guards.js';

const ANY_MEMBER: Role[] = ['builder', 'approver', 'admin'];
const runParams = z.object({ ws: z.string().uuid(), id: z.string().uuid() });
const listQuery = z.object({
  status: z.enum(['queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled']).optional(),
  agentId: z.string().uuid().optional(),
});

export function registerRunRoutes(app: FastifyInstance, db: Db, opts: { wakeWorker: () => void }): void {
  app.get('/api/ws/:ws/runs', async (req) => {
    const { ws } = z.object({ ws: z.string().uuid() }).parse(req.params);
    requireWorkspaceRole(req, ws, ANY_MEMBER);
    const q = listQuery.parse(req.query);
    const rows = await db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, ws),
          q.status ? eq(runs.status, q.status) : undefined,
          q.agentId ? eq(runs.agentId, q.agentId) : undefined,
        ),
      )
      .orderBy(desc(runs.createdAt))
      .limit(50);
    return { runs: rows };
  });

  /** The trace: every step with the raw and normalized model output, every tool call and approval. */
  app.get('/api/ws/:ws/runs/:id', async (req) => {
    const { ws, id } = runParams.parse(req.params);
    requireWorkspaceRole(req, ws, ANY_MEMBER);
    const run = await loadRun(db, ws, id);
    if (!run) throw new AppError('NOT_FOUND', 'Not found.', 404);
    const [steps, toolCalls, runApprovals] = await Promise.all([
      loadRunSteps(db, ws, id),
      loadToolCalls(db, ws, id),
      db
        .select()
        .from(approvals)
        .where(and(eq(approvals.workspaceId, ws), eq(approvals.runId, id))),
    ]);
    return { run, steps, toolCalls, approvals: runApprovals };
  });

  /**
   * Cancel (SPEC §10.10). A queued or waiting run is cancelled at once (its pending approval too);
   * a running one is stopped by its worker between steps. Committed effects are not reversed.
   */
  app.post('/api/ws/:ws/runs/:id/cancel', async (req) => {
    const { ws, id } = runParams.parse(req.params);
    requireWorkspaceRole(req, ws, ['builder']);
    const status = await db.transaction(async (tx) => {
      const res = await tx.execute<{ status: string }>(sql`
        UPDATE runs SET cancel_requested = true,
               status = CASE WHEN status IN ('queued', 'waiting_approval') THEN 'cancelled' ELSE status END,
               finished_at = CASE WHEN status IN ('queued', 'waiting_approval') THEN now() ELSE finished_at END
         WHERE id = ${id} AND workspace_id = ${ws}
        RETURNING status`);
      const row = res.rows[0];
      if (!row) throw new AppError('NOT_FOUND', 'Not found.', 404);
      if (row.status === 'cancelled') {
        await tx.execute(sql`
          UPDATE approvals SET status = 'cancelled', decided_at = now()
           WHERE run_id = ${id} AND workspace_id = ${ws} AND status = 'pending'`);
      }
      return row.status;
    });
    opts.wakeWorker();
    return { status };
  });
}
