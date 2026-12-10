# usage

Who spent what: one row in `llm_calls` per model call and per cache hit. Owns the table, reports on it.

- **Public API** (`index.ts`): `createUsageService({ db, logger })` with
  - `record({ requestId, userSub, conversationId?, model, route?, reason, promptTokens, completionTokens, latencyMs, cacheResult, escalated?, outcome?, traceId? })`:
    never throws (a failed write is logged with the request id).
  - `listByTrace(traceId)`: the rows of one request, in order (used by the admin trace lookup).
  - `summary({ from, to }) -> { requests, modelCalls, cache: { exact, semantic, misses, hitRate }, escalations, byModel }`.
  - `createUsageRoutes(service)`: `GET /admin/usage/summary?from=&to=` (ISO times, default the last 24
    hours, at most 92 days). Admin role only (from the verified token): 403 for anyone else.
- **Row meaning**: `cache_result` is `miss`, `exact`, `semantic`, or `skipped` (the cache was not consulted:
  a follow-up turn). `route` is `small` or `big` (null on a hit); `reason` is the router's reason or
  `cache_exact` / `cache_semantic`. `escalated` is true on the retry on the big model after the small
  one failed; the failed call keeps `outcome` `refusal`, `empty` or `error`. A cache hit has 0 tokens.
- **Hit rate** = (exact + semantic) / (exact + semantic + requests that missed). A follow-up that never
  asked the cache is not a miss. Tokens by model count model calls only.
- **Never stores** the question or the answer.
- **Depends on**: `identity` (the routes), `core`. **Owns tables**:
  `llm_calls(id, request_id, user_sub, conversation_id, model, route, reason, prompt_tokens, completion_tokens, latency_ms, cache_result, escalated, outcome, trace_id, created_at)`.
- **Test**: `pnpm test apps/api/src/modules/usage` (real Postgres).
