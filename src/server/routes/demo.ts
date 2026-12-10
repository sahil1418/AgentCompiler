import { createHash } from 'node:crypto';
import { and, eq, gt, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createDemoWorkspace, DEMO_PER_VISITOR_PER_HOUR, DEMO_ROLES } from '../../core/demo/create.js';
import { AppError } from '../../core/errors.js';
import type { Db } from '../../db/client.js';
import { writeAudit } from '../../db/repos/audit.js';
import { hitRateLimit } from '../../db/repos/rate-limits.js';
import { createSession, deleteSession, SESSION_DAYS } from '../../db/repos/sessions.js';
import { memberships, users, workspaces } from '../../db/schema/index.js';
import { clientLimitKey } from '../auth/client-ip.js';
import { sessionCookie } from '../auth/cookies.js';
import { requireUser } from '../auth/guards.js';

export type DemoRouteOptions = {
  secureCookies: boolean;
  /** Salt for the visitor key (SPEC §16.1): the raw IP is never stored with a demo workspace. */
  visitorHashSalt?: string;
};

/** The per-visitor key for demo limits: a salted hash, so the raw IP is never stored with a workspace. */
export function visitorKey(salt: string, ip: string): string {
  return createHash('sha256').update(`${salt}:${ip}`).digest('hex');
}

const switchBody = z.object({ role: z.enum(DEMO_ROLES) }).strict();

/**
 * Try demo (SPEC §4.7, §9.8). The visitor key is a salted hash of the client IP, which comes from
 * Fastify's req.ip with exactly TRUST_PROXY_HOPS trusted proxy hops (D25), so a faked
 * X-Forwarded-For header can't mint new visitors.
 */
export function registerDemoRoutes(app: FastifyInstance, db: Db, opts: DemoRouteOptions): void {
  const cookie = (token: string) => sessionCookie(token, SESSION_DAYS * 24 * 3600, opts.secureCookies);

  app.post('/api/demo', async (req, reply) => {
    if (!opts.visitorHashSalt) throw new AppError('DEMO_NOT_CONFIGURED', 'Try demo is not configured.', 503);
    const key = visitorKey(opts.visitorHashSalt, clientLimitKey(req.ip));
    if (!(await hitRateLimit(db, 'demo_create', key, DEMO_PER_VISITOR_PER_HOUR, 3600))) {
      throw new AppError(
        'RATE_LIMITED',
        `At most ${DEMO_PER_VISITOR_PER_HOUR} demo workspaces per hour. Please use the one you have.`,
        429,
      );
    }
    const { workspaceId, userIds } = await createDemoWorkspace(db, key);
    if (req.sessionToken) await deleteSession(db, req.sessionToken);
    const token = await createSession(db, userIds.builder);
    reply.header('set-cookie', cookie(token));
    return reply.code(201).send({ workspaceId });
  });

  /** Switch between the three users of the SAME demo workspace; normal users can never switch (§9.8). */
  app.post('/api/demo/switch', async (req, reply) => {
    const user = requireUser(req);
    const { role } = switchBody.parse(req.body);
    if (!user.demoWorkspaceId) throw new AppError('NOT_DEMO_USER', 'Only demo users can switch users.', 403);
    const [target] = await db
      .select({ id: users.id })
      .from(users)
      .innerJoin(
        memberships,
        and(eq(memberships.userId, users.id), eq(memberships.workspaceId, user.demoWorkspaceId)),
      )
      .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
      .where(
        and(
          // Both users must be bound to the same demo workspace, and it must not have expired.
          eq(users.demoWorkspaceId, user.demoWorkspaceId),
          eq(memberships.role, role),
          eq(workspaces.kind, 'demo'),
          gt(workspaces.expiresAt, sql`now()`),
        ),
      );
    if (!target) throw new AppError('NOT_FOUND', 'No such demo user.', 404);
    if (req.sessionToken) await deleteSession(db, req.sessionToken);
    const token = await createSession(db, target.id);
    await writeAudit(db, {
      workspaceId: user.demoWorkspaceId,
      actorType: 'user',
      actorId: user.id,
      action: 'demo_user_switched',
      targetType: 'user',
      targetId: target.id,
      details: { role },
    });
    reply.header('set-cookie', cookie(token));
    return { ok: true, role };
  });
}
