import { boolean, index, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/**
 * One row per model call and one per cache hit. Nothing here holds the question or the answer: who
 * asked (the token's `sub`), which model, why the router chose it, what it cost and whether the
 * cache answered instead.
 */
export const llmCalls = pgTable(
  'llm_calls',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** The HTTP request id: several rows share it when a turn escalated or looped over tools. */
    requestId: text('request_id').notNull(),
    userSub: text('user_sub').notNull(),
    /** No foreign key: usage must outlive a deleted conversation. */
    conversationId: uuid('conversation_id'),
    /** The model that answered (for a cache hit: the one that produced the cached answer). */
    model: text('model').notNull(),
    /** `small` or `big`. Null on a cache hit: the router was never asked. */
    route: text('route'),
    /** The router's reason, or `cache_exact` / `cache_semantic`. */
    reason: text('reason').notNull(),
    promptTokens: integer('prompt_tokens').notNull().default(0),
    completionTokens: integer('completion_tokens').notNull().default(0),
    latencyMs: integer('latency_ms').notNull().default(0),
    /** `miss`, `exact`, `semantic`, or `skipped` when the cache was not consulted (follow-up turns). */
    cacheResult: text('cache_result').notNull(),
    /** True on the call that exists because the small model's answer failed: the retry on the big one. */
    escalated: boolean('escalated').notNull().default(false),
    /** `ok`, `refusal` (the small model gave up), `empty`, or `error`. */
    outcome: text('outcome').notNull().default('ok'),
    /** The trace of the HTTP request (32 hex chars); null when tracing was off. */
    traceId: text('trace_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('llm_calls_created_at_idx').on(t.createdAt),
    index('llm_calls_trace_id_idx').on(t.traceId),
  ],
);
