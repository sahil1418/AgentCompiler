import { and, desc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { activateVersion } from '../../core/compiler/save.js';
import { AppError } from '../../core/errors.js';
import type { Db } from '../../db/client.js';
import { agents, agentVersions } from '../../db/schema/index.js';
import { requireWorkspaceRole, type Role } from '../auth/guards.js';

const ANY_MEMBER: Role[] = ['builder', 'approver', 'admin'];
const wsParams = z.object({ ws: z.string().uuid() });
const agentParams = wsParams.extend({ id: z.string().uuid() });
const versionParams = wsParams.extend({ vid: z.string().uuid() });
const activateBody = z.object({ versionId: z.string().uuid() }).strict();

const notFound = () => new AppError('NOT_FOUND', 'Not found.', 404);
const versionSummary = {
  id: agentVersions.id,
  versionNumber: agentVersions.versionNumber,
  source: agentVersions.source,
  llmMode: agentVersions.llmMode,
  specHash: agentVersions.specHash,
  createdAt: agentVersions.createdAt,
};

/** Agents and versions (SPEC §17). Compare, promote and rollback arrive with phase 10. */
export function registerAgentRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/ws/:ws/agents', async (req) => {
    const { ws } = wsParams.parse(req.params);
    requireWorkspaceRole(req, ws, ANY_MEMBER);
    const rows = await db
      .select({
        id: agents.id,
        name: agents.name,
        domain: agents.domain,
        activeVersionId: agents.activeVersionId,
        activeVersionNumber: agentVersions.versionNumber,
        createdAt: agents.createdAt,
      })
      .from(agents)
      .leftJoin(
        agentVersions,
        and(eq(agentVersions.workspaceId, agents.workspaceId), eq(agentVersions.id, agents.activeVersionId)),
      )
      .where(eq(agents.workspaceId, ws))
      .orderBy(desc(agents.createdAt))
      .limit(100);
    return { agents: rows };
  });

  app.get('/api/ws/:ws/agents/:id', async (req) => {
    const { ws, id } = agentParams.parse(req.params);
    requireWorkspaceRole(req, ws, ANY_MEMBER);
    const [agent] = await db
      .select()
      .from(agents)
      .where(and(eq(agents.workspaceId, ws), eq(agents.id, id)));
    if (!agent) throw notFound();
    const versions = await db
      .select(versionSummary)
      .from(agentVersions)
      .where(and(eq(agentVersions.workspaceId, ws), eq(agentVersions.agentId, id)))
      .orderBy(desc(agentVersions.versionNumber))
      .limit(100);
    return { agent, versions };
  });

  app.get('/api/ws/:ws/versions/:vid', async (req) => {
    const { ws, vid } = versionParams.parse(req.params);
    requireWorkspaceRole(req, ws, ANY_MEMBER);
    const [version] = await db
      .select({ ...versionSummary, agentId: agentVersions.agentId, spec: agentVersions.spec })
      .from(agentVersions)
      .where(and(eq(agentVersions.workspaceId, ws), eq(agentVersions.id, vid)));
    if (!version) throw notFound();
    return { version };
  });

  app.post('/api/ws/:ws/agents/:id/activate', async (req) => {
    const { ws, id } = agentParams.parse(req.params);
    const user = requireWorkspaceRole(req, ws, ['builder']);
    const { versionId } = activateBody.parse(req.body);
    return activateVersion(db, { workspaceId: ws, agentId: id, versionId, userId: user.id });
  });
}
