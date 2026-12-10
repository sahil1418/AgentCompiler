import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { remainingQuota, type QuotaLimits } from '../../core/llm/quota.js';
import type { Db } from '../../db/client.js';
import { requireWorkspaceRole } from '../auth/guards.js';

const wsParams = z.object({ ws: z.string().uuid() });

/**
 * GET /quota (SPEC §12.4): the real-AI budget left today for this workspace, the tightest of the app
 * (minus the owner reserve for demos), workspace and demo-visitor scopes. Reads only; fake mode needs
 * no quota, so with real AI off this says so and touches nothing.
 */
export function registerQuotaRoutes(app: FastifyInstance, db: Db, limits: QuotaLimits | null): void {
  app.get('/api/ws/:ws/quota', async (req) => {
    const { ws } = wsParams.parse(req.params);
    requireWorkspaceRole(req, ws, ['builder', 'approver', 'admin']);
    if (!limits) return { realAi: false };
    const r = await remainingQuota(db, limits, ws);
    return {
      realAi: true,
      requestsLeft: r.requestsLeft,
      tokensLeft: r.tokensLeft,
      resetTimeZone: limits.dayResetTz,
    };
  });
}
