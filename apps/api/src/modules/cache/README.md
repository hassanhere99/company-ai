# cache

Answers remembered for the next person who asks the same thing, **only when that is safe**.

- **Public API** (`index.ts`): `createCacheService({ db, redis, embedQuery, config, logger, now? })` with
  - `lookup({ message, roles, generation, promptHash, language, models, signal? }) -> { hit?, queryEmbedding? }`
    (`hit.kind` is `exact` or `semantic`; never throws, a cache problem is a miss);
  - `store({ ...the same scope, message, model, answer, citations, facts, queryEmbedding? })`: writes only
    if `checkCacheable(facts)` allows, and returns why not otherwise;
  - `sweep()`: deletes expired semantic rows (app.ts runs it on an interval).
  - Pure helpers: `scopeKey(parts)`, `normaliseMessage(text)`, `checkCacheable(facts)`.
- **Scope key** = sha256 of the sorted roles, the knowledge-base generation (`rag.generation()`), the prompt
  hash (template + guardrails text), the answer language and the model id. Two askers share an entry only
  if the keys are equal: there is no "similar" scope, and changing any part makes old entries unreachable.
  Chat looks up under each configured model id (`MODEL_SMALL`, `MODEL_BIG`), so an entry made by a model
  that is no longer configured is never served.
- **What is cacheable** (`cache.cacheable.ts`, ONE function, one test per rule): first turn only (no
  history); the input was not flagged or blocked; no tool call made or proposed; the answer completed
  normally (not interrupted, not canary-cut, not an error); not empty; and it does not name the asker
  (display name or email). The stored text is the redacted answer, with no emails kept, plus its citations.
- **Exact cache** (Redis, `cache:v1:exact:<scope>:<sha256(normalised message)>`, TTL `CACHE_TTL_SECONDS`).
  Normalised: NFKC, no invisible characters, lower case, one space between words, trailing punctuation cut.
- **Semantic cache** (`semantic_cache` table, pgvector): the question's embedding (query prefix, same model
  as rag), scope key, answer, citations, `created_at`, `expires_at`. The lookup is
  `scope_key in (<exact scope keys>) and embedding_model = <identity> and expires_at > now() and cosine >= CACHE_SEMANTIC_THRESHOLD`
  (default 0.95), nearest first. Rows from another embedding model, and expired rows, are ignored.
  No HNSW index on purpose: the scope narrows the rows to a handful and an exact scan is correct; add
  one (with iterative scan) only if a scope grows large.
- **Config**: `CACHE_ENABLED`, `CACHE_TTL_SECONDS`, `CACHE_SEMANTIC`, `CACHE_SEMANTIC_THRESHOLD`,
  `CACHE_SWEEP_INTERVAL_SECONDS`.
- **Depends on**: `rag` (the vector width), `core`, `@company-ai/contracts` (the citation shape).
  **Owns tables**: `semantic_cache(id, scope_key, embedding vector(768), embedding_model, answer, citations, model, created_at, expires_at)`.
- **Test**: `pnpm test apps/api/src/modules/cache` (real Postgres and Redis).
