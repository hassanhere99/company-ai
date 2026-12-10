import { integer, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { slack } from '../../core/schema.js';

/** There is no real Slack: "posting" a message means inserting a row here. */
export const messages = slack.table(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    number: integer('number').notNull().unique().generatedAlwaysAsIdentity(),
    /** Always stored with a leading "#", lower-case. */
    channel: text('channel').notNull(),
    text: text('text').notNull(),
    authorEmail: text('author_email').notNull(),
    /** Makes the write idempotent: the same key from the same person can insert only once. */
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('messages_idempotency_key_uq').on(t.authorEmail, t.idempotencyKey)],
);
