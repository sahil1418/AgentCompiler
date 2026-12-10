import type { FastifyInstance } from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { dummyPasswordHash, verifyPassword } from '../../core/auth/password.js';
import { AppError } from '../../core/errors.js';
import type { Db } from '../../db/client.js';
import { writeAudit } from '../../db/repos/audit.js';
import { hitRateLimit } from '../../db/repos/rate-limits.js';
import { createSession, deleteSession, SESSION_DAYS } from '../../db/repos/sessions.js';
import { users, workspaces } from '../../db/schema/index.js';
import { clientLimitKey } from '../auth/client-ip.js';
import { clearSessionCookie, sessionCookie } from '../auth/cookies.js';
import { requireUser } from '../auth/guards.js';

const loginBody = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1).max(200),
});

/** Login: 10 attempts per minute per client IP (SPEC §17). */
const LOGIN_LIMIT = 10;
const LOGIN_WINDOW_SECONDS = 60;

export function registerAuthRoutes(app: FastifyInstance, db: Db, opts: { secureCookies: boolean }): void {
  app.post('/api/auth/login', async (req, reply) => {
    const allowed = await hitRateLimit(
      db,
      'login',
      clientLimitKey(req.ip),
      LOGIN_LIMIT,
      LOGIN_WINDOW_SECONDS,
    );
    if (!allowed)
      throw new AppError('RATE_LIMITED', 'Too many sign-in attempts. Try again in a minute.', 429);

    const body = loginBody.parse(req.body);
    const [user] = await db.select().from(users).where(eq(users.email, body.email));

    // Demo users have no password and can never sign in here (SPEC §9.8). Missing users are checked
    // against a dummy hash so the response time doesn't reveal whether the email exists.
    const ok = user?.passwordHash
      ? await verifyPassword(body.password, user.passwordHash)
      : (await verifyPassword(body.password, await dummyPasswordHash()), false);

    if (!user || !ok) {
      await writeAudit(db, {
        workspaceId: null,
        actorType: 'user',
        actorId: user?.id ?? null,
        action: 'login_failed',
        // The email isn't stored for unknown accounts, so the log doesn't collect typos or guesses.
        details: { known_account: Boolean(user) },
      });
      throw new AppError('INVALID_CREDENTIALS', 'Wrong email or password.', 401);
    }

    const token = await createSession(db, user.id);
    await writeAudit(db, { workspaceId: null, actorType: 'user', actorId: user.id, action: 'login' });
    reply.header('set-cookie', sessionCookie(token, SESSION_DAYS * 24 * 3600, opts.secureCookies));
    return { ok: true };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    requireUser(req);
    if (req.sessionToken) await deleteSession(db, req.sessionToken);
    reply.header('set-cookie', clearSessionCookie(opts.secureCookies));
    return { ok: true };
  });

  app.get('/api/me', async (req) => {
    const user = requireUser(req);
    const ids = [...user.roles.keys()];
    const names = ids.length
      ? await db
          .select({ id: workspaces.id, name: workspaces.name, kind: workspaces.kind })
          .from(workspaces)
          .where(inArray(workspaces.id, ids))
      : [];
    const byId = new Map(names.map((w) => [w.id, w]));
    return {
      user: { id: user.id, email: user.email, name: user.name },
      isDemo: user.demoWorkspaceId !== null,
      workspaces: ids.map((id) => ({
        id,
        name: byId.get(id)?.name ?? '',
        kind: byId.get(id)?.kind ?? 'standard',
        roles: [...(user.roles.get(id) ?? [])].sort(),
      })),
    };
  });
}
