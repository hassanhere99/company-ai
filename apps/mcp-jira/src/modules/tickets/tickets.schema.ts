import { TICKET_PRIORITIES } from '@company-ai/contracts';
import { integer, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { jira } from '../../core/schema.js';

export const tickets = jira.table(
  'tickets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** 1, 2, 3... shown to people as ACME-1, ACME-2... */
    number: integer('number').notNull().unique().generatedAlwaysAsIdentity(),
    reporterEmail: text('reporter_email').notNull(),
    summary: text('summary').notNull(),
    description: text('description').notNull(),
    priority: text('priority', { enum: TICKET_PRIORITIES }).notNull(),
    status: text('status').notNull().default('open'),
    /** Makes the write idempotent: the same key from the same person can insert only once. */
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('tickets_idempotency_key_uq').on(t.reporterEmail, t.idempotencyKey)],
);
