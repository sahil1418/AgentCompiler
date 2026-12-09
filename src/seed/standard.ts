import { and, eq } from 'drizzle-orm';
import { hashPassword } from '../core/auth/password.js';
import type { Db } from '../db/client.js';
import { writeAudit } from '../db/repos/audit.js';
import { customers, memberships, users, workspaces } from '../db/schema/index.js';
import { seedSupportData } from './support-data.js';

export type StandardSeedOptions = {
  workspaceName: string;
  owner: { email: string; password: string };
  approver: { email: string; password: string };
  log?: (msg: string) => void;
};

/**
 * Your standard workspace, two users and the support data (SPEC §21.5). Idempotent: running it again
 * changes nothing, and existing users keep their passwords.
 *
 * Two users because the person who starts a run can't approve it (separation of duties):
 * owner → admin + builder, approver → approver.
 */
export async function runStandardSeed(db: Db, opts: StandardSeedOptions): Promise<{ workspaceId: string }> {
  const log = opts.log ?? (() => {});
  return db.transaction(async (tx) => {
    let [ws] = await tx
      .select()
      .from(workspaces)
      .where(and(eq(workspaces.name, opts.workspaceName), eq(workspaces.kind, 'standard')));
    if (!ws) {
      [ws] = await tx.insert(workspaces).values({ name: opts.workspaceName }).returning();
      log(`Created workspace "${opts.workspaceName}".`);
    }
    // Safe: found above or just inserted (insert … returning yields one row or throws).
    const workspaceId = ws!.id;

    const people = [
      { ...opts.owner, name: 'Owner', roles: ['admin', 'builder'] },
      { ...opts.approver, name: 'Approver', roles: ['approver'] },
    ];
    for (const p of people) {
      const email = p.email.toLowerCase();
      let [user] = await tx.select().from(users).where(eq(users.email, email));
      if (!user) {
        [user] = await tx
          .insert(users)
          .values({ email, name: p.name, passwordHash: await hashPassword(p.password) })
          .returning();
        log(`Created user ${email}.`);
      }
      for (const role of p.roles) {
        const inserted = await tx
          .insert(memberships)
          .values({ workspaceId, userId: user!.id, role })
          .onConflictDoNothing()
          .returning();
        if (inserted.length) {
          await writeAudit(tx, {
            workspaceId,
            actorType: 'system',
            actorId: 'seed',
            action: 'member_role_added',
            targetType: 'user',
            targetId: user!.id,
            details: { role },
          });
        }
      }
    }

    const existing = await tx
      .select({ id: customers.id })
      .from(customers)
      .where(eq(customers.workspaceId, workspaceId))
      .limit(1);
    if (existing.length === 0) {
      await seedSupportData(tx, workspaceId);
      log('Seeded customers, orders and payments.');
    } else {
      log('Support data already present; left unchanged.');
    }
    return { workspaceId };
  });
}
