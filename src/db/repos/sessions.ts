import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, sql } from 'drizzle-orm';
import type { Db } from '../client.js';
import { memberships, sessions, users, workspaces } from '../schema/index.js';

export const SESSION_DAYS = 7;

/** The DB stores only a hash of the cookie token, so a leaked sessions table gives no usable sessions. */
function sessionId(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Creates a session and returns the token for the cookie. Expiry uses database time. */
export async function createSession(db: Pick<Db, 'insert'>, userId: string): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.insert(sessions).values({
    id: sessionId(token),
    userId,
    expiresAt: sql`now() + make_interval(days => ${SESSION_DAYS})`,
  });
  return token;
}

export async function deleteSession(db: Db, token: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.id, sessionId(token)));
}

export type SessionUser = {
  id: string;
  email: string;
  name: string;
  demoWorkspaceId: string | null;
  /** workspaceId → roles */
  roles: Map<string, Set<string>>;
};

export async function findSessionUser(db: Db, token: string): Promise<SessionUser | null> {
  const [row] = await db
    .select({ id: users.id, email: users.email, name: users.name, demoWorkspaceId: users.demoWorkspaceId })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(and(eq(sessions.id, sessionId(token)), gt(sessions.expiresAt, sql`now()`)));
  if (!row) return null;

  const rows = await db
    .select({ workspaceId: memberships.workspaceId, role: memberships.role })
    .from(memberships)
    .innerJoin(workspaces, eq(workspaces.id, memberships.workspaceId))
    // An expired demo workspace grants nothing, even before cleanup deletes it.
    .where(
      and(
        eq(memberships.userId, row.id),
        sql`(${workspaces.expiresAt} IS NULL OR ${workspaces.expiresAt} > now())`,
      ),
    );
  const roles = new Map<string, Set<string>>();
  for (const r of rows) {
    const set = roles.get(r.workspaceId) ?? new Set<string>();
    set.add(r.role);
    roles.set(r.workspaceId, set);
  }
  return { ...row, roles };
}
