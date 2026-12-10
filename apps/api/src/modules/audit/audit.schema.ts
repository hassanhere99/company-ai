import { sql } from 'drizzle-orm';
import { check, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * Append-only: the repo has no update or delete, and the migration adds a trigger that refuses both
 * (even for the table owner) and revokes the privileges from PUBLIC.
 */
export const auditLog = pgTable(
  'audit_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    userSub: text('user_sub').notNull(),
    userRoles: text('user_roles')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    tool: text('tool').notNull(),
    /** Arguments with sensitive fields redacted (see audit.redact.ts). */
    args: jsonb('args').notNull(),
    decision: text('decision').notNull(),
    decidedBy: text('decided_by').notNull(),
    reason: text('reason'),
    requestId: text('request_id').notNull(),
    /** The trace of the HTTP request (32 hex chars); null when tracing was off. */
    traceId: text('trace_id'),
  },
  (t) => [
    check('audit_log_decision_check', sql`${t.decision} in ('allowed', 'denied', 'error')`),
    check('audit_log_decided_by_check', sql`${t.decidedBy} in ('api', 'server')`),
    index('audit_log_user_at_idx').on(t.userSub, t.at),
    index('audit_log_tool_at_idx').on(t.tool, t.at),
    index('audit_log_trace_id_idx').on(t.traceId),
  ],
);
