import type { Db } from '../client.js';
import { auditLog } from '../schema/index.js';

/** Anything with an insert method: the db itself or a transaction (so audit commits with the change). */
type Writer = Pick<Db, 'insert'>;

export type AuditEntry = {
  workspaceId: string | null;
  actorType: 'user' | 'system' | 'agent';
  actorId: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  details?: Record<string, unknown>;
};

/** Appends an audit entry (SPEC §19.10). The table is append-only at the DB level. */
export async function writeAudit(db: Writer, entry: AuditEntry): Promise<void> {
  await db.insert(auditLog).values({
    workspaceId: entry.workspaceId,
    actorType: entry.actorType,
    actorId: entry.actorId,
    action: entry.action,
    targetType: entry.targetType ?? null,
    targetId: entry.targetId ?? null,
    details: entry.details ?? {},
  });
}
