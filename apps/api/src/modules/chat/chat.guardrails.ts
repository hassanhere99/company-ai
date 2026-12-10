import type { Role } from '@company-ai/contracts';
import type { AuditEntry, AuditService } from '../audit/index.js';

/**
 * Guardrail decisions share the audit log with tool decisions. They are recorded under a `guardrail.*`
 * tool name: `denied` when something was blocked or withheld, `allowed` when it went through with a
 * flag or a redaction. They hold rule ids, scores and counts, never the text itself: the log must not
 * become a copy of what people typed or of what a poisoned document said.
 */
export type GuardrailStage = 'input' | 'tool_output' | 'output';

export interface GuardrailAuditContext {
  userId: string;
  roles: Role[];
  requestId: string;
  /** The request's trace id, so the audit row can be found from a trace and the other way round. */
  traceId?: string | undefined;
}

export function recordGuardrail(
  audit: Pick<AuditService, 'record'>,
  ctx: GuardrailAuditContext,
  stage: GuardrailStage,
  entry: Pick<AuditEntry, 'decision' | 'reason' | 'args'>,
): Promise<void> {
  return audit.record({
    userSub: ctx.userId,
    userRoles: ctx.roles,
    tool: `guardrail.${stage}`,
    decidedBy: 'api',
    requestId: ctx.requestId,
    ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
    ...entry,
  });
}
