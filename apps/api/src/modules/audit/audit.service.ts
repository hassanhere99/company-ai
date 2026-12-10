import type { Logger } from '../../core/logger.js';
import type { Db } from '../../core/db.js';
import { redactArgs } from './audit.redact.js';
import { createAuditRepo } from './audit.repo.js';
import type { AuditEntry, AuditRecord } from './audit.types.js';

export interface AuditService {
  /**
   * Append one tool-call decision. The arguments are redacted here, so no caller can forget.
   * Never throws: a failing audit write is logged loudly (with the request id) and the chat goes on,
   * because refusing every answer when the log is down is the worse trade for this demo. LAYER-5
   * says what a stricter system would do (write before acting, fail closed).
   */
  record(entry: AuditEntry): Promise<void>;
  /** A person's most recent decisions, newest first. */
  listByUser(userSub: string, limit?: number): Promise<AuditRecord[]>;
  /** Every decision recorded under one trace id, in order. */
  listByTrace(traceId: string): Promise<AuditRecord[]>;
}

export function createAuditService({ db, logger }: { db: Db; logger: Logger }): AuditService {
  const repo = createAuditRepo(db);
  return {
    async record(entry) {
      try {
        await repo.insert({ ...entry, args: redactArgs(entry.args) as Record<string, unknown> });
      } catch (err) {
        logger.error(
          { err, requestId: entry.requestId, tool: entry.tool, decision: entry.decision },
          'AUDIT WRITE FAILED: a tool decision is missing from audit_log',
        );
      }
    },
    listByUser: (userSub, limit = 50) => repo.listByUser(userSub, limit),
    listByTrace: (traceId) => repo.listByTrace(traceId),
  };
}
