import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { writeAudit } from '../../db/repos/audit.js';
import { agents, agentVersionEvents, agentVersions, compileSessions } from '../../db/schema/index.js';
import { AppError } from '../errors.js';
import { PLATFORM_POLICY_VERSION } from '../policy/platform.js';
import { validateSpec } from '../spec/validate.js';
import { resultOf, stateOf, type Exchange } from './result.js';
import type { CompileDomain } from './types.js';

export type SaveInput = {
  workspaceId: string;
  sessionId: string;
  userId: string;
  acknowledgeUnsupported: boolean;
};
export type SaveResult = { agentId: string; versionId: string; versionNumber: number; created: boolean };

/**
 * POST …/save (SPEC §7.1 stage 5, §14.1). Saves only if validation is ok, no question is open, and
 * unsupported items are acknowledged. Everything is re-derived and re-checked inside the transaction
 * after locking the session (invariant 11); an identical spec returns the existing version (T-VER-02).
 */
export async function saveCompile(db: Db, input: SaveInput): Promise<SaveResult> {
  const { workspaceId, userId } = input;
  return db.transaction(async (tx) => {
    // Locks the session: two concurrent saves of one session can't both create a version.
    const [row] = await tx
      .select()
      .from(compileSessions)
      .where(and(eq(compileSessions.workspaceId, workspaceId), eq(compileSessions.id, input.sessionId)))
      .for('update');
    if (!row) throw new AppError('NOT_FOUND', 'Not found.', 404);
    const state = stateOf(row.exchanges);
    if (state.saved) {
      const [v] = await tx
        .select({ versionNumber: agentVersions.versionNumber })
        .from(agentVersions)
        .where(and(eq(agentVersions.workspaceId, workspaceId), eq(agentVersions.id, state.saved.versionId)));
      return { ...state.saved, versionNumber: v?.versionNumber ?? 0, created: false };
    }
    if (row.status !== 'open')
      throw new AppError('COMPILE_SESSION_CLOSED', 'This compile session is closed.', 409);

    const result = resultOf(row.id, row.domain as CompileDomain, row.llmMode as 'real' | 'fake', state);
    if (result.status === 'nothing_supported') {
      throw new AppError(
        'NOTHING_SUPPORTED',
        'Nothing in this description is supported, so there is nothing to save.',
        409,
      );
    }
    if (result.status === 'needs_answers') {
      throw new AppError('QUESTIONS_OPEN', 'Answer the open questions before saving.', 409);
    }
    const validation = result.validation;
    if (!validation?.ok) {
      throw new AppError('SPEC_INVALID', 'The draft spec has validation errors, so it cannot be saved.', 409);
    }
    if (result.unsupported.length > 0 && !input.acknowledgeUnsupported) {
      throw new AppError(
        'UNSUPPORTED_NOT_ACKNOWLEDGED',
        'Confirm that the unsupported requests will not be part of the agent.',
        409,
      );
    }
    const spec = validation.spec;

    let agentId = row.agentId;
    let activeVersionId: string | null = null;
    if (agentId) {
      // Locks the agent: version numbers are assigned one at a time (UNIQUE (agent_id, version_number) backs this up).
      const [agent] = await tx
        .select({ activeVersionId: agents.activeVersionId })
        .from(agents)
        .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, agentId)))
        .for('update');
      if (!agent) throw new AppError('NOT_FOUND', 'Not found.', 404);
      activeVersionId = agent.activeVersionId;
    } else {
      const [agent] = await tx
        .insert(agents)
        .values({ workspaceId, name: spec.name, domain: spec.domain, createdBy: userId })
        .returning({ id: agents.id });
      agentId = agent!.id; // INSERT … RETURNING always returns the row
    }

    const [existing] = await tx
      .select({ id: agentVersions.id, versionNumber: agentVersions.versionNumber })
      .from(agentVersions)
      .where(and(eq(agentVersions.agentId, agentId), eq(agentVersions.specHash, validation.specHash)));
    let version = existing;
    if (!version) {
      const [next] = await tx
        .select({ n: sql<number>`coalesce(max(${agentVersions.versionNumber}), 0)::int + 1` })
        .from(agentVersions)
        .where(eq(agentVersions.agentId, agentId));
      const [inserted] = await tx
        .insert(agentVersions)
        .values({
          workspaceId,
          agentId,
          versionNumber: next!.n,
          spec,
          specHash: validation.specHash,
          platformPolicyVersion: PLATFORM_POLICY_VERSION,
          source: 'compiler',
          parentVersionId: activeVersionId,
          compileSessionId: row.id,
          llmMode: row.llmMode,
          createdBy: userId,
        })
        .returning({ id: agentVersions.id, versionNumber: agentVersions.versionNumber });
      version = inserted!;
    }

    const saved: Exchange = { stage: 'saved', agentId, versionId: version.id };
    await tx
      .update(compileSessions)
      .set({
        status: 'saved',
        agentId,
        draftSpec: spec,
        exchanges: [...(row.exchanges as Exchange[]), saved],
        updatedAt: sql`now()`,
      })
      .where(eq(compileSessions.id, row.id));
    await writeAudit(tx, {
      workspaceId,
      actorType: 'user',
      actorId: userId,
      action: 'agent_version_saved',
      targetType: 'agent_version',
      targetId: version.id,
      details: {
        agentId,
        versionNumber: version.versionNumber,
        specHash: validation.specHash,
        llmMode: row.llmMode,
        reusedExisting: Boolean(existing),
        acknowledgedUnsupported: result.unsupported.map((u) => u.request),
      },
    });
    return { agentId, versionId: version.id, versionNumber: version.versionNumber, created: !existing };
  });
}

export type ActivateInput = { workspaceId: string; agentId: string; versionId: string; userId: string };

/**
 * POST /agents/:id/activate (SPEC §4.1 step 6). Direct activation is allowed until eval suites exist
 * (phase 9); the promotion gate (§14.2) takes over then. The spec is re-validated against the current
 * platform policy first, and the change is recorded as an append-only event plus an audit entry.
 */
export async function activateVersion(db: Db, input: ActivateInput): Promise<{ activated: boolean }> {
  const { workspaceId, agentId, versionId, userId } = input;
  return db.transaction(async (tx) => {
    // Locks the agent so two activations are applied one after the other, each with its own event.
    const [agent] = await tx
      .select({ activeVersionId: agents.activeVersionId })
      .from(agents)
      .where(and(eq(agents.workspaceId, workspaceId), eq(agents.id, agentId)))
      .for('update');
    if (!agent) throw new AppError('NOT_FOUND', 'Not found.', 404);
    const [version] = await tx
      .select({ spec: agentVersions.spec })
      .from(agentVersions)
      .where(
        and(
          eq(agentVersions.workspaceId, workspaceId),
          eq(agentVersions.agentId, agentId),
          eq(agentVersions.id, versionId),
        ),
      );
    if (!version) throw new AppError('NOT_FOUND', 'Not found.', 404);
    if (!validateSpec(version.spec).ok) {
      throw new AppError(
        'SPEC_INVALID_NOW',
        'This version no longer passes the current platform policy.',
        409,
      );
    }
    if (agent.activeVersionId === versionId) return { activated: false };
    await tx.update(agents).set({ activeVersionId: versionId }).where(eq(agents.id, agentId));
    await tx
      .insert(agentVersionEvents)
      .values({ workspaceId, agentId, versionId, action: 'activated', actorId: userId });
    await writeAudit(tx, {
      workspaceId,
      actorType: 'user',
      actorId: userId,
      action: 'agent_version_activated',
      targetType: 'agent_version',
      targetId: versionId,
      details: { agentId, previousVersionId: agent.activeVersionId },
    });
    return { activated: true };
  });
}
