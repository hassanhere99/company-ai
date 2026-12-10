export {
  createCacheService,
  type CacheConfig,
  type CacheService,
  type CacheServiceDeps,
  type LookupInput,
  type StoreInput,
  type StoreResult,
} from './cache.service.js';
export {
  checkCacheable,
  type Cacheability,
  type CacheabilityFacts,
  type NotCacheableReason,
} from './cache.cacheable.js';
export { normaliseMessage, scopeKey } from './cache.scope.js';
export type {
  CachedAnswer,
  CachedCitation,
  CacheContext,
  CacheHit,
  CacheLookup,
  ScopeParts,
} from './cache.types.js';
