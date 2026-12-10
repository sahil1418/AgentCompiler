import { desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../core/errors.js';
import { getTool } from '../../core/tools/registry.js';
import type { Db } from '../../db/client.js';
import { faultInjections, workspaces } from '../../db/schema/index.js';
import { requireWorkspaceRole } from '../auth/guards.js';

const wsParams = z.object({ ws: z.string().uuid() });
const createBody = z
  .object({ toolName: z.string().min(1).max(64), remaining: z.number().int().min(1).max(5) })
  .strict();

/**
 * Fault injection (SPEC §4.7 step 6, §10.8): "make create_refund fail on its next N attempts", so
 * reviewers can watch retries in the live trace. Demo and eval-sandbox workspaces only; a DB trigger
 * enforces the same rule (§9.8), this check just gives a clear error first.
 */
export function registerFaultRoutes(app: FastifyInstance, db: Db): void {
  async function requireSandbox(ws: string) {
    const [row] = await db.select({ kind: workspaces.kind }).from(workspaces).where(eq(workspaces.id, ws));
    if (row?.kind !== 'demo' && row?.kind !== 'eval_sandbox') {
      throw new AppError('FAULTS_NOT_ALLOWED', 'Fault injection is only available in demo workspaces.', 409);
    }
  }

  app.get('/api/ws/:ws/faults', async (req) => {
    const { ws } = wsParams.parse(req.params);
    requireWorkspaceRole(req, ws, ['builder']);
    const rows = await db
      .select({
        id: faultInjections.id,
        toolName: faultInjections.toolName,
        remaining: faultInjections.remaining,
      })
      .from(faultInjections)
      .where(eq(faultInjections.workspaceId, ws))
      .orderBy(desc(faultInjections.createdAt))
      .limit(20);
    return { faults: rows };
  });

  app.post('/api/ws/:ws/faults', async (req, reply) => {
    const { ws } = wsParams.parse(req.params);
    const user = requireWorkspaceRole(req, ws, ['builder']);
    const body = createBody.parse(req.body);
    await requireSandbox(ws);
    if (!getTool(body.toolName)) throw new AppError('UNKNOWN_TOOL', `No tool named '${body.toolName}'.`, 400);
    const [row] = await db
      .insert(faultInjections)
      .values({ workspaceId: ws, toolName: body.toolName, remaining: body.remaining, createdBy: user.id })
      .returning({ id: faultInjections.id });
    return reply.code(201).send({ id: row!.id });
  });

  app.delete('/api/ws/:ws/faults', async (req) => {
    const { ws } = wsParams.parse(req.params);
    requireWorkspaceRole(req, ws, ['builder']);
    await db.delete(faultInjections).where(eq(faultInjections.workspaceId, ws));
    return { ok: true };
  });
}
