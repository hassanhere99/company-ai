import { z } from 'zod';

export const AUDIT_DECISIONS = ['allowed', 'denied', 'error'] as const;
/** Where the decision was taken: the API (its role filter, the human's answer) or an MCP server. */
export const AUDIT_DECIDERS = ['api', 'server'] as const;

export const AuditEntrySchema = z.object({
  /** The token's `sub` of the person on whose behalf the tool was called. */
  userSub: z.string().min(1),
  /** Their roles at that moment (from the request's own token). */
  userRoles: z.array(z.string()),
  /** Namespaced tool name, e.g. `hr.get_salary`. */
  tool: z.string().min(1),
  /** The arguments as the model supplied them. Sensitive fields are redacted on the way in. */
  args: z.record(z.string(), z.unknown()),
  /**
   * `allowed`: the call was permitted and ran. `denied`: refused by policy (or by the human).
   * `error`: permitted, but it failed (bad arguments, unknown tool, timeout, tool error).
   */
  decision: z.enum(AUDIT_DECISIONS),
  decidedBy: z.enum(AUDIT_DECIDERS),
  /** Short machine-readable cause, e.g. `role_not_allowed`, `forbidden`, `user_declined`, `timeout`. */
  reason: z.string().max(200).optional(),
  /** The HTTP request id, to find the log lines of the same request. */
  requestId: z.string().min(1),
  /** The trace id of the request (the same as `X-Trace-Id`): the link from a decision to its spans. */
  traceId: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export interface AuditRecord extends Omit<AuditEntry, 'reason' | 'traceId'> {
  id: string;
  at: Date;
  reason: string | null;
  traceId: string | null;
}
