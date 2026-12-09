import { and, desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { decideApproval, expireOnRead } from '../../core/approvals/service.js';
import { AppError } from '../../core/errors.js';
import type { Db } from '../../db/client.js';
import { loadConversationMessages, loadRun, loadToolCalls } from '../../db/repos/runtime.js';
import { approvals, runs } from '../../db/schema/index.js';
import { requireWorkspaceRole } from '../auth/guards.js';

const params = z.object({ ws: z.string().uuid(), id: z.string().uuid() });
const listQuery = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'expired', 'cancelled']).optional(),
});
const decideBody = z.object({ note: z.string().trim().max(500).optional() }).strict();

/** Approvals inbox and decisions (SPEC §11, §17). Approver role only; the starter can't decide. */
export function registerApprovalRoutes(app: FastifyInstance, db: Db, opts: { wakeWorker: () => void }): void {
  app.get('/api/ws/:ws/approvals', async (req) => {
    const { ws } = z.object({ ws: z.string().uuid() }).parse(req.params);
    requireWorkspaceRole(req, ws, ['approver']);
    const { status } = listQuery.parse(req.query);
    await expireOnRead(db, ws, opts.wakeWorker);
    const rows = await db
      .select({
        approval: approvals,
        startedBy: runs.startedByUserId,
        llmMode: runs.llmMode,
        conversationId: runs.conversationId,
      })
      .from(approvals)
      .innerJoin(runs, and(eq(runs.id, approvals.runId), eq(runs.workspaceId, approvals.workspaceId)))
      .where(and(eq(approvals.workspaceId, ws), status ? eq(approvals.status, status) : undefined))
      .orderBy(desc(approvals.createdAt))
      .limit(50);
    return {
      approvals: rows.map((r) => ({
        ...r.approval,
        startedByUserId: r.startedBy,
        llmMode: r.llmMode,
        conversationId: r.conversationId,
      })),
    };
  });

  /** Everything an approver needs: frozen args, amount, the conversation, the run's tool calls. */
  app.get('/api/ws/:ws/approvals/:id', async (req) => {
    const { ws, id } = params.parse(req.params);
    requireWorkspaceRole(req, ws, ['approver']);
    await expireOnRead(db, ws, opts.wakeWorker);
    const [approval] = await db
      .select()
      .from(approvals)
      .where(and(eq(approvals.workspaceId, ws), eq(approvals.id, id)));
    if (!approval) throw new AppError('NOT_FOUND', 'Not found.', 404);
    const run = await loadRun(db, ws, approval.runId);
    const toolCalls = await loadToolCalls(db, ws, approval.runId);
    const conversation = run?.conversationId
      ? await loadConversationMessages(db, ws, run.conversationId)
      : [];
    return {
      approval,
      run,
      toolCalls,
      messages: conversation.map((m) => ({ role: m.role, content: m.content, createdAt: m.createdAt })),
    };
  });

  for (const decision of ['approved', 'rejected'] as const) {
    const path = decision === 'approved' ? 'approve' : 'reject';
    app.post(`/api/ws/:ws/approvals/:id/${path}`, async (req) => {
      const { ws, id } = params.parse(req.params);
      const user = requireWorkspaceRole(req, ws, ['approver']);
      const { note } = decideBody.parse(req.body ?? {});
      try {
        const { runId } = await decideApproval(db, {
          workspaceId: ws,
          approvalId: id,
          userId: user.id,
          decision,
          note,
        });
        return { status: decision, runId };
      } finally {
        // Wake on decision; also after an expiry found while deciding (its run was re-queued).
        opts.wakeWorker();
      }
    });
  }
}
