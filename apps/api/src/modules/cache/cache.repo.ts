import { and, inArray, lte, sql } from 'drizzle-orm';
import type { Db } from '../../core/db.js';
import { semanticCache } from './cache.schema.js';
import type { CachedAnswer } from './cache.types.js';

export interface NearestQuery {
  embedding: number[];
  embeddingModel: string;
  /** The exact scope keys that may answer. Never a pattern, never "similar" ones. */
  scopeKeys: string[];
  /** Cosine similarity the match must reach (inclusive). */
  threshold: number;
  now: Date;
}

/** The only file that queries `semantic_cache`. */
export function createCacheRepo(db: Db) {
  return {
    /**
     * The closest stored question inside the scope(s), by cosine distance, if it is at least
     * `threshold` similar. Expired rows and rows made by another embedding model are not considered.
     * Scope, expiry and model are part of the WHERE clause: another scope's rows are never ranked.
     */
    async nearest(q: NearestQuery): Promise<(CachedAnswer & { similarity: number }) | undefined> {
      if (q.scopeKeys.length === 0) return undefined;
      const vec = sql`${JSON.stringify(q.embedding)}::vector`;
      const distance = sql`(${semanticCache.embedding} <=> ${vec})`;
      const [row] = await db
        .select({
          answer: semanticCache.answer,
          citations: semanticCache.citations,
          model: semanticCache.model,
          similarity: sql<number>`1 - ${distance}`,
        })
        .from(semanticCache)
        .where(
          and(
            inArray(semanticCache.scopeKey, q.scopeKeys),
            sql`${semanticCache.embeddingModel} = ${q.embeddingModel}`,
            sql`${semanticCache.expiresAt} > ${q.now.toISOString()}::timestamptz`,
            sql`1 - ${distance} >= ${q.threshold}`,
          ),
        )
        .orderBy(distance)
        .limit(1);
      return row ? { ...row, similarity: Number(row.similarity) } : undefined;
    },

    async insert(row: {
      scopeKey: string;
      embedding: number[];
      embeddingModel: string;
      entry: CachedAnswer;
      expiresAt: Date;
    }): Promise<void> {
      await db.insert(semanticCache).values({
        scopeKey: row.scopeKey,
        embedding: row.embedding,
        embeddingModel: row.embeddingModel,
        answer: row.entry.answer,
        citations: row.entry.citations,
        model: row.entry.model,
        expiresAt: row.expiresAt,
      });
    },

    /** Delete expired rows. Returns how many. */
    async deleteExpired(now: Date): Promise<number> {
      const gone = await db
        .delete(semanticCache)
        .where(lte(semanticCache.expiresAt, now))
        .returning({ id: semanticCache.id });
      return gone.length;
    },
  };
}
