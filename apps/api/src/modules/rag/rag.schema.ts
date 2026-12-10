import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  vector,
} from 'drizzle-orm/pg-core';

/** Size of every embedding vector. nomic-embed-text produces 768; the column is fixed to match. */
export const EMBEDDING_DIMENSIONS = 768;

export const documents = pgTable('documents', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Path relative to the ingested folder, e.g. `leave-policy.md`. One row per file. */
  sourcePath: text('source_path').notNull().unique(),
  title: text('title').notNull(),
  /** Roles allowed to read this document. Retrieval filters on it in SQL (`acl_roles && $roles`). */
  aclRoles: text('acl_roles').array().notNull(),
  /** sha256 of the file bytes. Same hash = nothing to re-embed. */
  sha256: text('sha256').notNull(),
  /** Which model made this document's vectors. Vectors from different models cannot be compared. */
  embeddingModel: text('embedding_model').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const chunks = pgTable(
  'chunks',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    documentId: uuid('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    /** Position inside the document, from 0. */
    ord: integer('ord').notNull(),
    /** "Leave Policy > Sick leave". Also the first line of `content`. */
    headingPath: text('heading_path').notNull(),
    /** Heading path line, blank line, then the text. This is what the model reads. */
    content: text('content').notNull(),
    embedding: vector('embedding', { dimensions: EMBEDDING_DIMENSIONS }).notNull(),
    /**
     * Set at ingest when the chunk looks like an injection attempt (layer 6). The row is kept so a
     * human can review it, but retrieval never returns it.
     */
    quarantined: boolean('quarantined').notNull().default(false),
    /** Why it was quarantined (rule ids). Null when not quarantined. */
    quarantineReason: text('quarantine_reason'),
  },
  (t) => [
    unique('chunks_document_ord_unique').on(t.documentId, t.ord),
    // Approximate nearest neighbours by cosine distance (`<=>`).
    index('chunks_embedding_hnsw_idx').using('hnsw', t.embedding.op('vector_cosine_ops')),
  ],
);

/**
 * One row (id = 1): the knowledge base's generation. It goes up by one in the same transaction as
 * every change to what retrieval can return (a document added, changed or deleted), and never goes
 * down. Anything derived from the knowledge base, such as cached answers, puts the generation in its
 * key, so a change makes the old entries unreachable without anyone flushing anything.
 */
export const kbState = pgTable(
  'kb_state',
  {
    id: integer('id').primaryKey().default(1),
    generation: bigint('generation', { mode: 'number' }).notNull().default(0),
  },
  (t) => [check('kb_state_single_row', sql`${t.id} = 1`)],
);
