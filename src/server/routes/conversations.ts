import { and, desc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../core/errors.js';
import { CUSTOMER_PRESETS, findCustomerPreset } from '../../core/llm/fake/presets.js';
import { requireQuotaLeft, type QuotaLimits } from '../../core/llm/quota.js';
import type { Db } from '../../db/client.js';
import { hitRateLimit } from '../../db/repos/rate-limits.js';
import { loadConversation, loadConversationMessages } from '../../db/repos/runtime.js';
import { agents, agentVersions, conversations, customers, messages, runs } from '../../db/schema/index.js';
import { requireUser, requireWorkspaceRole, type Role } from '../auth/guards.js';
import { compilePresetList } from './compiler.js';

const ANY_MEMBER: Role[] = ['builder', 'approver', 'admin'];
const UNFINISHED = ['queued', 'running', 'waiting_approval'];

export type RuntimeRouteOptions = {
  /** Wake trigger (SPEC §10.11): a run was queued. */
  wakeWorker: () => void;
  /** Real AI (provider, model, quota limits), or null: then only fake mode works. */
  realAi: { provider: string; model: string; limits: QuotaLimits } | null;
};

const wsParams = z.object({ ws: z.string().uuid() });
const convParams = wsParams.extend({ cid: z.string().uuid() });
const createBody = z
  .object({
    agentId: z.string().uuid(),
    versionId: z.string().uuid().optional(),
    customerId: z.string().uuid(),
    llmMode: z.enum(['real', 'fake']),
  })
  .strict();
const messageBody = z.object({ content: z.string().trim().min(1).max(2000) }).strict();

const notFound = () => new AppError('NOT_FOUND', 'Not found.', 404);

export function registerConversationRoutes(app: FastifyInstance, db: Db, opts: RuntimeRouteOptions): void {
  /**
   * Real mode needs a configured provider and quota left today; otherwise it is refused here, before
   * anything starts (SPEC §12.4). Fake mode is never offered automatically in its place (§12.5).
   */
  async function requireRealAi(ws: string): Promise<void> {
    if (!opts.realAi) {
      throw new AppError(
        'REAL_AI_NOT_CONFIGURED',
        'Real AI is not configured on this server. Use fake AI mode.',
        409,
      );
    }
    await requireQuotaLeft(db, opts.realAi.limits, ws);
  }

  /** The fixed agent descriptions and customer messages fake mode accepts (SPEC §12.5). */
  app.get('/api/fake-presets', async (req) => {
    requireUser(req);
    return {
      agentDescriptions: compilePresetList(),
      customerMessages: CUSTOMER_PRESETS.map((p) => ({
        key: p.key,
        label: p.label,
        text: p.text,
        expect: p.expect,
      })),
    };
  });

  /** Test customers the console can act as (SPEC §4.2). Names and emails only. */
  app.get('/api/ws/:ws/customers', async (req) => {
    const { ws } = wsParams.parse(req.params);
    requireWorkspaceRole(req, ws, ANY_MEMBER);
    const rows = await db
      .select({ id: customers.id, name: customers.name, email: customers.email })
      .from(customers)
      .where(eq(customers.workspaceId, ws))
      .orderBy(customers.name)
      .limit(100);
    return { customers: rows };
  });

  app.post('/api/ws/:ws/conversations', async (req, reply) => {
    const { ws } = wsParams.parse(req.params);
    const user = requireWorkspaceRole(req, ws, ['builder']);
    const body = createBody.parse(req.body);
    // The mode is fixed here for the whole conversation and never switched automatically (§12.5).
    if (body.llmMode === 'real') await requireRealAi(ws);
    const [agent] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, ws), eq(agents.id, body.agentId)));
    if (!agent) throw notFound();
    const versionId = body.versionId ?? agent.activeVersionId;
    if (!versionId)
      throw new AppError(
        'NO_ACTIVE_VERSION',
        'This agent has no active version yet. Activate one first.',
        409,
      );
    const [version] = await db
      .select({ id: agentVersions.id })
      .from(agentVersions)
      .where(
        and(
          eq(agentVersions.workspaceId, ws),
          eq(agentVersions.agentId, agent.id),
          eq(agentVersions.id, versionId),
        ),
      );
    if (!version) throw notFound();
    const [customer] = await db
      .select({ id: customers.id })
      .from(customers)
      .where(and(eq(customers.workspaceId, ws), eq(customers.id, body.customerId)));
    if (!customer) throw notFound();
    const [row] = await db
      .insert(conversations)
      .values({
        workspaceId: ws,
        agentId: agent.id,
        agentVersionId: version.id,
        customerId: customer.id,
        llmMode: body.llmMode,
        createdByUserId: user.id,
      })
      .returning({ id: conversations.id });
    return reply.code(201).send({ conversationId: row!.id, llmMode: body.llmMode });
  });

  app.post('/api/ws/:ws/conversations/:cid/messages', async (req, reply) => {
    const { ws, cid } = convParams.parse(req.params);
    const user = requireWorkspaceRole(req, ws, ['builder']);
    const { content } = messageBody.parse(req.body);
    if (!(await hitRateLimit(db, 'message', user.id, 30, 60))) {
      throw new AppError('RATE_LIMITED', 'Too many messages. Please wait a minute.', 429);
    }
    const conv = await loadConversation(db, ws, cid);
    if (!conv) throw notFound();
    // Fake mode answers only scripted inputs; anything else is refused here, so no request can
    // ever reach a missing fake script (SPEC §12.5).
    if (conv.llmMode === 'fake' && !findCustomerPreset(content)) {
      throw new AppError(
        'FAKE_INPUT_NOT_PRESET',
        'Fake AI mode accepts only the preset customer messages. Pick one from the list, or start a real-AI conversation.',
        400,
      );
    }
    if (conv.llmMode === 'real') await requireRealAi(ws);
    const runId = await db.transaction(async (tx) => {
      // Locks the conversation so two messages can't both start a run.
      await tx
        .select({ id: conversations.id })
        .from(conversations)
        .where(eq(conversations.id, conv.id))
        .for('update');
      const busy = await tx
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(eq(runs.workspaceId, ws), eq(runs.conversationId, conv.id), inArray(runs.status, UNFINISHED)),
        );
      if (busy.length)
        throw new AppError('RUN_IN_PROGRESS', 'The agent is still working on the previous message.', 409);
      const [run] = await tx
        .insert(runs)
        .values({
          workspaceId: ws,
          agentId: conv.agentId,
          agentVersionId: conv.agentVersionId,
          conversationId: conv.id,
          actingCustomerId: conv.customerId,
          startedByUserId: user.id,
          trigger: 'customer_message',
          llmMode: conv.llmMode,
          provider: conv.llmMode === 'fake' ? 'fake' : (opts.realAi?.provider ?? 'none'),
          model: conv.llmMode === 'fake' ? 'fake' : (opts.realAi?.model ?? 'none'),
        })
        .returning({ id: runs.id });
      await tx
        .insert(messages)
        .values({ workspaceId: ws, conversationId: conv.id, role: 'customer', content, runId: run!.id });
      return run!.id;
    });
    opts.wakeWorker();
    return reply.code(202).send({ runId });
  });

  app.get('/api/ws/:ws/conversations/:cid', async (req) => {
    const { ws, cid } = convParams.parse(req.params);
    requireWorkspaceRole(req, ws, ANY_MEMBER);
    const conv = await loadConversation(db, ws, cid);
    if (!conv) throw notFound();
    const msgs = await loadConversationMessages(db, ws, cid);
    const convRuns = await db
      .select({
        id: runs.id,
        status: runs.status,
        outcome: runs.outcome,
        failureReason: runs.failureReason,
        llmMode: runs.llmMode,
        createdAt: runs.createdAt,
      })
      .from(runs)
      .where(and(eq(runs.workspaceId, ws), eq(runs.conversationId, cid)))
      .orderBy(desc(runs.createdAt))
      .limit(50);
    return {
      conversation: conv,
      messages: msgs.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        runId: m.runId,
        createdAt: m.createdAt,
      })),
      runs: convRuns,
    };
  });
}
