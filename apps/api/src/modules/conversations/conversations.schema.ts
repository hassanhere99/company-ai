import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

import type { StoredToolCall } from './conversations.types.js';

export const messageRole = pgEnum('message_role', ['user', 'assistant', 'tool']);

export const conversations = pgTable('conversations', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    conversationId: uuid('conversation_id')
      .notNull()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    /** Strictly increasing, so history order never depends on clock ties. */
    seq: bigint('seq', { mode: 'number' }).notNull().generatedAlwaysAsIdentity(),
    role: messageRole('role').notNull(),
    content: text('content').notNull(),
    /** True when the answer was cut short (client left, timeout, provider failure). */
    interrupted: boolean('interrupted').notNull().default(false),
    /** True when the answer was replayed from the cache and no model produced it (layer 7). */
    cached: boolean('cached').notNull().default(false),
    /** Which system prompt version produced this answer. Null on user messages. */
    promptVersion: text('prompt_version'),
    /** sha256 of that prompt's template, to trace an answer to the exact prompt. Null on user messages. */
    promptHash: text('prompt_hash'),
    /**
     * Chunks that were in the model's context for this answer, in citation order: `[1]` is the first
     * id. No foreign key on purpose: re-ingesting a document replaces its chunks, and the old
     * answer must keep its record of what the model saw.
     */
    contextChunkIds: uuid('context_chunk_ids')
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    /** On an assistant message that asked for tools: `[{ id, name, arguments }]`. */
    toolCalls: jsonb('tool_calls').$type<StoredToolCall[]>(),
    /** On a tool message: the id of the call it answers. */
    toolCallId: text('tool_call_id'),
    /** On a tool message: the tool that produced the content. */
    toolName: text('tool_name'),
    /**
     * The model that wrote this answer (assistant messages). Null on user and tool messages, and on a
     * refusal that no model produced. With the prompt hash and `trace_id` this is the answer to
     * "why did it say that yesterday": which model, told what, in which trace.
     */
    model: text('model'),
    /** `small` or `big` (the router's tier). Null on a replay from the cache and on non-answers. */
    route: text('route'),
    /** The trace (32 hex chars) of the HTTP request that stored this message. Null when tracing is off. */
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('messages_conversation_seq_idx').on(t.conversationId, t.seq),
    index('messages_trace_id_idx').on(t.traceId),
  ],
);
