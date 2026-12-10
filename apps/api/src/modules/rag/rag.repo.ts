import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../core/db.js';
import { chunks, documents } from './rag.schema.js';
import type { RetrievedChunk } from './rag.types.js';

export interface StoredDocument {
  id: string;
  sourcePath: string;
  sha256: string;
  embeddingModel: string;
}

export interface NewDocument {
  sourcePath: string;
  title: string;
  aclRoles: string[];
  sha256: string;
  embeddingModel: string;
  chunks: {
    ord: number;
    headingPath: string;
    content: string;
    embedding: number[];
    quarantined: boolean;
    quarantineReason: string | null;
  }[];
}

/** Rows per INSERT. Each row carries a 768-number vector, so keep statements modest. */
const INSERT_BATCH = 50;

/**
 * How many candidates the HNSW index looks at per search (pgvector's default is 40). The role filter
 * is applied to those candidates, so a role that may read little needs a wide net to still get `k`
 * results. Must be at least the largest `k` (RAG_TOP_K allows 50).
 */
const HNSW_EF_SEARCH = 100;

/** The only file that queries `documents` and `chunks`. */
export function createRagRepo(db: Db) {
  return {
    async listDocuments(): Promise<StoredDocument[]> {
      return db
        .select({
          id: documents.id,
          sourcePath: documents.sourcePath,
          sha256: documents.sha256,
          embeddingModel: documents.embeddingModel,
        })
        .from(documents)
        .orderBy(asc(documents.sourcePath));
    },

    /**
     * Create or update a document and replace all of its chunks, in ONE transaction. A reader sees
     * either the old chunks or the new ones, never a mix, and a failure leaves the old ones intact.
     */
    async replaceDocument(doc: NewDocument): Promise<{ id: string }> {
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(documents)
          .values({
            sourcePath: doc.sourcePath,
            title: doc.title,
            aclRoles: doc.aclRoles,
            sha256: doc.sha256,
            embeddingModel: doc.embeddingModel,
          })
          .onConflictDoUpdate({
            target: documents.sourcePath,
            set: {
              title: doc.title,
              aclRoles: doc.aclRoles,
              sha256: doc.sha256,
              embeddingModel: doc.embeddingModel,
              updatedAt: sql`now()`,
            },
          })
          .returning({ id: documents.id });
        if (!row) throw new Error('upsert into documents returned no row');

        await tx.delete(chunks).where(eq(chunks.documentId, row.id));
        for (let i = 0; i < doc.chunks.length; i += INSERT_BATCH) {
          await tx
            .insert(chunks)
            .values(
              doc.chunks.slice(i, i + INSERT_BATCH).map((c) => ({ documentId: row.id, ...c })),
            );
        }
        return { id: row.id };
      });
    },

    /** Delete documents (their chunks go with them). Returns how many were deleted. */
    async deleteDocuments(ids: string[]): Promise<number> {
      if (ids.length === 0) return 0;
      const deleted = await db
        .delete(documents)
        .where(inArray(documents.id, ids))
        .returning({ id: documents.id });
      return deleted.length;
    },

    /**
     * Clean up after chunks were deleted or replaced. Dead index entries would otherwise take up
     * slots among the HNSW candidates and make searches return fewer than `k` results, and the
     * planner needs fresh statistics. Cheap at this size; run it after a bulk change.
     */
    async vacuumChunks(): Promise<void> {
      await db.execute(sql`vacuum (analyze) ${chunks}`);
    },

    /** The distinct embedding models of every stored document. */
    async embeddingModels(): Promise<string[]> {
      const rows = await db
        .selectDistinct({ model: documents.embeddingModel })
        .from(documents)
        .orderBy(asc(documents.embeddingModel));
      return rows.map((r) => r.model);
    },

    /**
     * The `limit` chunks closest to `embedding` by cosine distance, among documents whose
     * `acl_roles` overlap `roles`, leaving out quarantined chunks. The role filter is part of the query, so a chunk the caller may
     * not read is never loaded, let alone ranked.
     */
    async search(input: {
      embedding: number[];
      roles: readonly string[];
      limit: number;
    }): Promise<RetrievedChunk[]> {
      if (input.roles.length === 0) return [];
      const query = sql`${JSON.stringify(input.embedding)}::vector`;
      const distance = sql`(${chunks.embedding} <=> ${query})`;
      const roles = sql.join(
        input.roles.map((r) => sql`${r}`),
        sql`, `,
      );
      const rows = await db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('hnsw.ef_search', ${String(HNSW_EF_SEARCH)}, true)`);
        return tx
          .select({
            chunkId: chunks.id,
            documentId: documents.id,
            title: documents.title,
            sourcePath: documents.sourcePath,
            headingPath: chunks.headingPath,
            content: chunks.content,
            score: sql<number>`1 - ${distance}`,
          })
          .from(chunks)
          .innerJoin(documents, eq(chunks.documentId, documents.id))
          .where(
            and(
              sql`${documents.aclRoles} && ARRAY[${roles}]::text[]`,
              // A chunk that looked like an injection at ingest is never shown to the model.
              eq(chunks.quarantined, false),
            ),
          )
          .orderBy(distance)
          .limit(input.limit);
      });
      return rows.map((r) => ({ ...r, score: Number(r.score) }));
    },
  };
}

export type RagRepo = ReturnType<typeof createRagRepo>;
