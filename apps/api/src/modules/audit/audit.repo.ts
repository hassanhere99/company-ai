import { desc, eq } from 'drizzle-orm';
import type { Db } from '../../core/db.js';
import { auditLog } from './audit.schema.js';
import type { AuditEntry, AuditRecord } from './audit.types.js';

/**
 * The only file that queries `audit_log`. There is deliberately no update and no delete here, and
 * the database refuses them too (see the migration).
 */
export function createAuditRepo(db: Db) {
  return {
    async insert(entry: AuditEntry): Promise<void> {
      await db.insert(auditLog).values({
        userSub: entry.userSub,
        userRoles: entry.userRoles,
        tool: entry.tool,
        args: entry.args,
        decision: entry.decision,
        decidedBy: entry.decidedBy,
        reason: entry.reason ?? null,
        requestId: entry.requestId,
      });
    },

    async listByUser(userSub: string, limit: number): Promise<AuditRecord[]> {
      const rows = await db
        .select()
        .from(auditLog)
        .where(eq(auditLog.userSub, userSub))
        .orderBy(desc(auditLog.at), desc(auditLog.id))
        .limit(limit);
      return rows.map((r) => ({
        id: r.id,
        at: r.at,
        userSub: r.userSub,
        userRoles: r.userRoles,
        tool: r.tool,
        args: r.args as Record<string, unknown>,
        decision: r.decision as AuditRecord['decision'],
        decidedBy: r.decidedBy as AuditRecord['decidedBy'],
        reason: r.reason,
        requestId: r.requestId,
      }));
    },
  };
}
