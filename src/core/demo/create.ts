import { eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { writeAudit } from '../../db/repos/audit.js';
import {
  agents,
  agentVersionEvents,
  agentVersions,
  memberships,
  users,
  workspaces,
} from '../../db/schema/index.js';
import { seedSupportData } from '../../seed/support-data.js';
import { DEMO_SUPPORT_SPEC } from '../../seed/support-spec.js';
import { AppError } from '../errors.js';
import { PLATFORM_POLICY_VERSION } from '../policy/platform.js';
import { specHash } from '../spec/canonical.js';

/** SPEC §9.3 and D21. */
export const DEMO_LIFETIME_HOURS = 24;
export const DEMO_ACTIVE_CAP = 30;
export const DEMO_PER_VISITOR_PER_HOUR = 3;

export const DEMO_ROLES = ['builder', 'approver', 'admin'] as const;
export type DemoRole = (typeof DEMO_ROLES)[number];
const DEMO_NAMES: Record<DemoRole, string> = {
  builder: 'Demo Builder',
  approver: 'Demo Approver',
  admin: 'Demo Admin',
};

/**
 * Try demo (SPEC §4.7, §21.5): a fresh demo workspace with the support data, an active support agent,
 * and three password-less demo users bound to it. One transaction, so a failure leaves nothing behind.
 * Not yet included: the eval suite and historical real-AI records (phases 9 and 11).
 */
export async function createDemoWorkspace(
  db: Db,
  visitorKey: string,
): Promise<{ workspaceId: string; userIds: Record<DemoRole, string> }> {
  return db.transaction(async (tx) => {
    // Prevents: two concurrent creations both passing the cap check below and exceeding it.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('demo_workspace_create'))`);
    const active = await tx.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM workspaces WHERE kind = 'demo' AND expires_at > now()`,
    );
    if (Number(active.rows[0]?.n ?? 0) >= DEMO_ACTIVE_CAP) {
      throw new AppError(
        'DEMO_CAP_REACHED',
        'All demo slots are in use right now. Please try again later.',
        503,
      );
    }

    const [ws] = await tx
      .insert(workspaces)
      .values({
        name: 'Demo workspace',
        kind: 'demo',
        expiresAt: sql`now() + make_interval(hours => ${DEMO_LIFETIME_HOURS})`,
        visitorKey,
      })
      .returning({ id: workspaces.id });
    const workspaceId = ws!.id; // INSERT … RETURNING always returns the row
    await seedSupportData(tx, workspaceId);

    const userIds = {} as Record<DemoRole, string>;
    for (const role of DEMO_ROLES) {
      // Synthetic address on the reserved .invalid domain; no password, so /auth/login can never accept it.
      const [u] = await tx
        .insert(users)
        .values({
          email: `demo-${role}-${workspaceId}@demo.invalid`,
          name: DEMO_NAMES[role],
          demoWorkspaceId: workspaceId,
        })
        .returning({ id: users.id });
      userIds[role] = u!.id;
      await tx.insert(memberships).values({ workspaceId, userId: u!.id, role });
    }

    const [agent] = await tx
      .insert(agents)
      .values({
        workspaceId,
        name: DEMO_SUPPORT_SPEC.name,
        domain: DEMO_SUPPORT_SPEC.domain,
        createdBy: userIds.builder,
      })
      .returning({ id: agents.id });
    const [version] = await tx
      .insert(agentVersions)
      .values({
        workspaceId,
        agentId: agent!.id,
        versionNumber: 1,
        spec: DEMO_SUPPORT_SPEC,
        specHash: specHash(DEMO_SUPPORT_SPEC),
        platformPolicyVersion: PLATFORM_POLICY_VERSION,
        source: 'demo_seed',
        createdBy: userIds.builder,
      })
      .returning({ id: agentVersions.id });
    await tx.update(agents).set({ activeVersionId: version!.id }).where(eq(agents.id, agent!.id));
    await tx
      .insert(agentVersionEvents)
      .values({
        workspaceId,
        agentId: agent!.id,
        versionId: version!.id,
        action: 'activated',
        reason: 'demo seed',
      });
    await writeAudit(tx, {
      workspaceId,
      actorType: 'system',
      actorId: null,
      action: 'demo_created',
      targetType: 'workspace',
      targetId: workspaceId,
    });
    return { workspaceId, userIds };
  });
}
