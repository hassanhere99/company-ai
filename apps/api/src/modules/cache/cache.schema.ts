import { index, jsonb, pgTable, text, timestamp, uuid, vector } from 'drizzle-orm/pg-core';
import { EMBEDDING_DIMENSIONS } from '../rag/index.js';
import type { CachedCitation } from './cache.types.js';

/**
 * The semantic cache: answers keyed by the MEANING of the question (its embedding), but only ever
 * looked up inside one scope key (`scope_key = $1` in the SQL, never "nearest across everyone").
 */
export const semanticCache = pgTable(
  'semantic_cache',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** sha256 of roles, generation, prompt hash, language and model (see cache.scope.ts). */
    scopeKey: text('scope_key').notNull(),
    /** The question embedded with the query prefix, by the same model rag uses. */
    embedding: vector('embedding', { dimensions: EMBEDDING_DIMENSIONS }).notNull(),
    /** `<provider>:<model>` that made the vector. Rows from another embedding model are ignored. */
    embeddingModel: text('embedding_model').notNull(),
    answer: text('answer').notNull(),
    citations: jsonb('citations').$type<CachedCitation[]>().notNull(),
    /** The chat model that produced the answer (also inside the scope key; kept for the usage log). */
    model: text('model').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    // Lookups are `scope_key in (...) and expires_at > now()`, then a distance order over that small set.
    index('semantic_cache_scope_idx').on(t.scopeKey, t.expiresAt),
    index('semantic_cache_expires_idx').on(t.expiresAt),
  ],
);
