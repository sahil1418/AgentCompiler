import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { answerCompile, getCompile, startCompile } from '../../core/compiler/service.js';
import { saveCompile } from '../../core/compiler/save.js';
import { answerSchema, type CompilerModel } from '../../core/compiler/types.js';
import { AppError } from '../../core/errors.js';
import { COMPILE_PRESETS, findCompilePreset } from '../../core/llm/fake/compile-presets.js';
import { requireQuotaLeft, type QuotaLimits } from '../../core/llm/quota.js';
import type { LlmMode } from '../../core/llm/types.js';
import type { Db } from '../../db/client.js';
import { requireWorkspaceRole } from '../auth/guards.js';

export type CompilerRouteOptions = {
  /** The compiler model for a mode. Real mode throws REAL_AI_NOT_CONFIGURED until phase 3. */
  compilerModelFor: (mode: LlmMode, workspaceId: string) => CompilerModel;
  /** Real-AI quota limits, to refuse a real compile up front when today's budget is gone. */
  realAiLimits: QuotaLimits | null;
};

const wsParams = z.object({ ws: z.string().uuid() });
const sessionParams = wsParams.extend({ id: z.string().uuid() });
const startBody = z
  .object({
    domain: z.enum(['customer_support', 'inventory']),
    description: z.string().trim().min(1).max(4000),
    llmMode: z.enum(['real', 'fake']),
    agentId: z.string().uuid().optional(),
  })
  .strict();
const answersBody = z.object({ answers: z.array(answerSchema).min(1).max(10) }).strict();
const saveBody = z.object({ acknowledgeUnsupported: z.boolean().default(false) }).strict();

/** The agent descriptions fake mode accepts (SPEC §12.5), for GET /fake-presets. */
export function compilePresetList() {
  return COMPILE_PRESETS.map((p) => ({
    key: p.key,
    label: p.label,
    domain: p.domain,
    text: p.text,
    expect: p.expect,
  }));
}

/** Compile sessions (SPEC §7, §17 "Catalog and compiler"). Builders only. */
export function registerCompilerRoutes(app: FastifyInstance, db: Db, opts: CompilerRouteOptions): void {
  app.post('/api/ws/:ws/compile-sessions', async (req, reply) => {
    const { ws } = wsParams.parse(req.params);
    const user = requireWorkspaceRole(req, ws, ['builder']);
    const body = startBody.parse(req.body);
    if (body.domain === 'inventory') {
      throw new AppError('DOMAIN_NOT_AVAILABLE', 'Inventory agents are not available yet.', 400);
    }
    // Fake mode answers only scripted descriptions, so no request can reach a missing script (§12.5).
    if (body.llmMode === 'fake' && !findCompilePreset(body.description, body.domain)) {
      throw new AppError(
        'FAKE_INPUT_NOT_PRESET',
        'Fake AI mode accepts only the preset agent descriptions. Pick one from the list, or use real AI.',
        400,
      );
    }
    const model = opts.compilerModelFor(body.llmMode, ws);
    if (body.llmMode === 'real' && opts.realAiLimits) await requireQuotaLeft(db, opts.realAiLimits, ws);
    const result = await startCompile(db, model, {
      workspaceId: ws,
      userId: user.id,
      domain: body.domain,
      description: body.description,
      ...(body.agentId ? { agentId: body.agentId } : {}),
    });
    return reply.code(201).send(result);
  });

  app.get('/api/ws/:ws/compile-sessions/:id', async (req) => {
    const { ws, id } = sessionParams.parse(req.params);
    requireWorkspaceRole(req, ws, ['builder']);
    return getCompile(db, ws, id);
  });

  app.post('/api/ws/:ws/compile-sessions/:id/answers', async (req) => {
    const { ws, id } = sessionParams.parse(req.params);
    requireWorkspaceRole(req, ws, ['builder']);
    const { answers } = answersBody.parse(req.body);
    return answerCompile(db, (mode) => opts.compilerModelFor(mode, ws), {
      workspaceId: ws,
      sessionId: id,
      answers,
    });
  });

  app.post('/api/ws/:ws/compile-sessions/:id/save', async (req) => {
    const { ws, id } = sessionParams.parse(req.params);
    const user = requireWorkspaceRole(req, ws, ['builder']);
    const { acknowledgeUnsupported } = saveBody.parse(req.body ?? {});
    return saveCompile(db, { workspaceId: ws, sessionId: id, userId: user.id, acknowledgeUnsupported });
  });
}
