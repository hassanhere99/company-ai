import { createHash } from 'node:crypto';
import type { Db } from '../../core/db.js';
import type { Logger } from '../../core/logger.js';
import type { Redis } from '../../core/redis.js';
import { checkCacheable, type Cacheability, type CacheabilityFacts } from './cache.cacheable.js';
import { createCacheRepo } from './cache.repo.js';
import { normaliseMessage, scopeKey } from './cache.scope.js';
import {
  CachedAnswerSchema,
  type CachedAnswer,
  type CacheContext,
  type CacheLookup,
} from './cache.types.js';

export interface CacheConfig {
  /** How long an entry lives, in both stores. */
  ttlSeconds: number;
  /** Cosine similarity a stored question must reach to answer a new one. */
  semanticThreshold: number;
  /** Off: only the exact cache is used. */
  semanticEnabled: boolean;
  /** `<provider>:<model>` of the query embeddings; semantic rows of any other identity are ignored. */
  embeddingIdentity: string;
}

export interface CacheServiceDeps {
  db: Db;
  redis: Redis;
  /** Embeds a question exactly as retrieval does (query prefix included). */
  embedQuery: (text: string, signal?: AbortSignal) => Promise<number[]>;
  config: CacheConfig;
  logger: Pick<Logger, 'warn'>;
  now?: () => Date;
}

export interface LookupInput extends CacheContext {
  message: string;
  /**
   * The model ids that may have produced an answer this turn would accept (the configured small and
   * big models). An entry made by a model that is no longer configured is never found.
   */
  models: readonly string[];
  signal?: AbortSignal;
}

export interface StoreInput extends CacheContext {
  message: string;
  /** The model that produced the answer. */
  model: string;
  answer: CachedAnswer['answer'];
  citations: CachedAnswer['citations'];
  /** What happened in this turn: `store` refuses anything `checkCacheable` refuses. */
  facts: CacheabilityFacts;
  /** From `lookup`, so the question is not embedded twice. */
  queryEmbedding?: number[];
}

export type StoreResult = Cacheability | { cacheable: true; failed: true };

export interface CacheService {
  /**
   * Find an answer for this question in exactly this scope: exact match first (Redis), then, if
   * enabled, the nearest stored question in the same scope above the similarity threshold. Never
   * throws: a cache problem is a miss (logged), because the cache is an optimisation.
   */
  lookup(input: LookupInput): Promise<CacheLookup>;
  /**
   * Store an answer, if `checkCacheable` allows it. Returns why not, or `{ cacheable: true }`
   * (with `failed` when Redis or Postgres refused the write, which is logged, not thrown).
   */
  store(input: StoreInput): Promise<StoreResult>;
  /** Delete expired semantic rows (Redis expires its own). Returns how many. */
  sweep(): Promise<number>;
}

export function createCacheService({
  db,
  redis,
  embedQuery,
  config,
  logger,
  now = () => new Date(),
}: CacheServiceDeps): CacheService {
  const repo = createCacheRepo(db);
  const exactKey = (scope: string, message: string) =>
    `cache:v1:exact:${scope}:${createHash('sha256').update(normaliseMessage(message)).digest('hex')}`;

  return {
    async lookup(input) {
      const { message, models, signal } = input;
      const scopes = models.map((model) => scopeKey({ ...input, model }));
      let queryEmbedding: number[] | undefined;

      try {
        if (scopes.length > 0) {
          const raws = await redis.mget(...scopes.map((s) => exactKey(s, message)));
          for (const raw of raws) {
            if (!raw) continue;
            const parsed = CachedAnswerSchema.safeParse(JSON.parse(raw));
            if (parsed.success) return { hit: { ...parsed.data, kind: 'exact', similarity: 1 } };
            logger.warn('an exact cache entry could not be read and was ignored');
          }
        }
      } catch (err) {
        logger.warn({ err }, 'exact cache lookup failed: treating it as a miss');
      }

      if (!config.semanticEnabled) return {};
      try {
        queryEmbedding = await embedQuery(message, signal);
        const found = await repo.nearest({
          embedding: queryEmbedding,
          embeddingModel: config.embeddingIdentity,
          scopeKeys: scopes,
          threshold: config.semanticThreshold,
          now: now(),
        });
        if (found) {
          const { similarity, ...entry } = found;
          return { hit: { ...entry, kind: 'semantic', similarity }, queryEmbedding };
        }
      } catch (err) {
        logger.warn({ err }, 'semantic cache lookup failed: treating it as a miss');
      }
      return queryEmbedding ? { queryEmbedding } : {};
    },

    async store(input) {
      const verdict = checkCacheable(input.facts);
      if (!verdict.cacheable) return verdict;

      const scope = scopeKey({ ...input, model: input.model });
      const entry: CachedAnswer = {
        answer: input.answer,
        citations: input.citations,
        model: input.model,
      };
      let failed = false;
      try {
        await redis.set(
          exactKey(scope, input.message),
          JSON.stringify(entry),
          'EX',
          config.ttlSeconds,
        );
      } catch (err) {
        failed = true;
        logger.warn({ err }, 'exact cache write failed');
      }
      if (config.semanticEnabled) {
        try {
          const embedding = input.queryEmbedding ?? (await embedQuery(input.message));
          await repo.insert({
            scopeKey: scope,
            embedding,
            embeddingModel: config.embeddingIdentity,
            entry,
            expiresAt: new Date(now().getTime() + config.ttlSeconds * 1000),
          });
        } catch (err) {
          failed = true;
          logger.warn({ err }, 'semantic cache write failed');
        }
      }
      return failed ? { cacheable: true, failed: true } : { cacheable: true };
    },

    sweep: () => repo.deleteExpired(now()),
  };
}
