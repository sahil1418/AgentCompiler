import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError } from '../../core/errors.js';
import type { Db } from '../../db/client.js';
import { findSessionUser, type SessionUser } from '../../db/repos/sessions.js';
import { readCookie, SESSION_COOKIE } from './cookies.js';

declare module 'fastify' {
  interface FastifyRequest {
    user: SessionUser | null;
    sessionToken: string | null;
  }
}

export type Role = 'builder' | 'approver' | 'admin';

/** Loads the signed-in user (if any) on every request. Routes then call the guards below. */
export function registerSessionLoader(app: FastifyInstance, db: Db): void {
  app.decorateRequest('user', null);
  app.decorateRequest('sessionToken', null);
  app.addHook('preHandler', async (req) => {
    // Health checks must never touch the database (SPEC §10.11).
    if (!req.url.startsWith('/api/')) return;
    const token = readCookie(req.headers.cookie, SESSION_COOKIE);
    if (!token) return;
    req.sessionToken = token;
    req.user = await findSessionUser(db, token);
  });
}

export function requireUser(req: FastifyRequest): SessionUser {
  if (!req.user) throw new AppError('UNAUTHENTICATED', 'Please sign in.', 401);
  return req.user;
}

/**
 * The workspace comes from the URL, and access is checked against the session's memberships.
 * Not a member → 404, so other workspaces' IDs aren't confirmed to exist (T-AUTH-02).
 * Member without any of the roles → 403 (T-AUTH-01).
 */
export function requireWorkspaceRole(req: FastifyRequest, workspaceId: string, roles: Role[]): SessionUser {
  const user = requireUser(req);
  const held = user.roles.get(workspaceId);
  if (!held) throw new AppError('NOT_FOUND', 'Not found.', 404);
  if (!roles.some((r) => held.has(r))) {
    throw new AppError('FORBIDDEN', `This needs the ${roles.join(' or ')} role.`, 403);
  }
  return user;
}
