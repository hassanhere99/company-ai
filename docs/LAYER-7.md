# Layer 7: cache, router, limits, usage

Layer 6 left a bill: 50 people saying "hi" were 50 calls to the biggest model. This layer stops paying
for the same answer twice, picks the cheapest model that can answer, and caps what one user can spend.

```mermaid
flowchart TD
  A[request + token] --> RL{rate limit, daily budget}
  RL -- over --> E429[429 + Retry-After, no model work]
  RL --> L{conversation lock}
  L -- busy --> E409[409 conversation_busy]
  L --> G{input guardrails}
  G -- block --> REF[refusal, never cached]
  G --> C{cache lookup: exact, then semantic}
  C -- hit --> RP[replay tokens + citations through the output guard, done cached:true]
  C -- miss --> RET[retrieve for the user's roles]
  RET --> RT{route}
  RT -- small --> SM[small model]
  RT -- big or tools --> BG[big model + tool loop]
  SM -- refusal, empty, error --> BG
  SM --> OG[output guard]
  BG --> OG
  OG --> ST[cache store if cacheable]
  RP --> U[(llm_calls)]
  OG --> U
```

## Key files, in reading order

1. `modules/cache/cache.scope.ts` and `cache.cacheable.ts`: who an answer may be shared with, and when it may be stored at all.
2. `modules/cache/cache.service.ts`: exact (Redis) and semantic (pgvector) lookup, store, sweep.
3. `modules/rag/rag.service.ts`: `generation()`, bumped by every ingest that changes or prunes anything.
4. `modules/router/router.route.ts`: `route(turn)`, a pure function; `router.refusal.ts` spots a refusal.
5. `modules/limits/limits.service.ts`: token bucket, daily budget, conversation lock.
6. `modules/chat/chat.service.ts`, `chat.loop.ts`, `chat.replay.ts`: the pipeline above.
7. `modules/usage/`: `llm_calls` and `GET /admin/usage/summary`.

## Why the cache scope is the authorization scope

A cache that ignores who is asking hands carol's (hr) salary-band answer to alice (intern). So the key is
a sha256 of the sorted roles, the knowledge-base generation, the prompt hash, the answer language and the
model that wrote the answer. There is no "similar" scope: the semantic table is read with
`scope_key IN (...)` plus a cosine threshold, never by similarity of scopes. The leak test has carol ask,
then alice ask the same and a near-identical question: both miss, and alice sees no salary content or
citation. Roles `[employee, hr]` and `[hr, employee]` are one scope; `[employee]` and `[hr]` are two.

## What is never cached

One function, `checkCacheable`, one unit test per rule: only a first turn (a follow-up depends on
history); no tool call used or proposed (the answer is about one person's live data); no flagged input;
only a normally completed answer (not interrupted, not cut by the canary); and not an answer that names
the asker (it would show their name to the next person). The stored text is the redacted answer.

## Exact and semantic

Exact: Redis key = scope + the message normalised (NFKC, lower case, collapsed spaces, trailing
punctuation off), TTL `CACHE_TTL_SECONDS`. Semantic: a table in Postgres; a row counts if the scope key
matches, it has not expired, it was embedded by the same model, and cosine >= `CACHE_SEMANTIC_THRESHOLD`
(0.95). The tradeoff: lower the threshold and more questions hit (cheaper) but "how many sick days"
and "how many casual days" may be treated as one question; raise it and wrong hits vanish with the
savings. A wrong semantic hit is a wrong answer shown with confidence, so the default is strict.

## Invalidation without flushes

Nobody flushes anything. The generation is in the key, and every ingest that changes or removes a
document bumps it in the same transaction, so old entries simply stop being found and expire. A changed
prompt template changes the prompt hash, and a changed model id changes the key too. Expired semantic
rows are ignored and swept on an interval.

## Routing

`route()` returns `{ model: 'small' | 'big', reason }` from: greeting and small talk (English, Roman
Urdu, Urdu), message length, action verbs in the three languages plus the tools shown to the role,
retrieval top score and number of relevant chunks, and conversation length. Whenever tools are shown the
model is big. A small answer that is a refusal or "I do not know" while retrieval found strong context,
or that is empty or an error, is retried once on the big model. Both calls are recorded; never twice.
The start of a small answer is held back (300 characters) only in that case, so nothing is retracted.

## Limits

Per user, a Redis Lua token bucket (`RATE_LIMIT_PER_MINUTE`) and a daily token budget
(`RATE_LIMIT_DAILY_TOKENS`, UTC day). Either gives 429 with `Retry-After` and a code (`rate_limited`,
`daily_token_budget_exceeded`) before any model work; a cache hit counts as a request but costs no
tokens. One turn at a time per conversation: `SET NX` with a TTL and a token-checked Lua release; the
second concurrent turn is a 409, the confirm flow takes the same lock.

## Cost math (from `chat.cache.test.ts`)

| Scenario                                      | Layer 6 | Layer 7                    |
| --------------------------------------------- | ------- | -------------------------- |
| 50 users say "hi"                             | 50 big  | 1 small + 49 exact hits    |
| 50 users, 5 distinct role sets, one question  | 50 big  | 5 calls (one per role set) |
| carol (hr) then alice (intern), same question | 2       | 2 (never shared)           |

## Tradeoffs

- Stampede: users asking at the same moment all miss; only later ones hit.
- Names that are common words can make an answer "name the asker", so it is not cached.
- Heuristic routing can miss that a question needs a tool; escalation covers only strong-context refusals.
- The daily budget is charged after the request, so one request can overshoot it.
- Limits fail open if Redis is down (see ADR 0004).
- `llm_calls` records the model per call but is not linked to stored messages.

## The problem it leaves

`chat.problem.test.ts`: someone changes `MODEL_SMALL` to a cheaper model. Answers silently turn wrong
("30 sick days" instead of 10), no record links a bad answer to the change (stored messages carry the
same prompt hash and no model), and CI stays green. "Yeh galat kyun bola? Kal toh sahi tha." Phase 8
(evals, traces, a model-config gate in CI) fixes this.

## Manual check with Ollama

```bash
docker compose -f infra/docker-compose.yml up -d
scripts/pull-models.sh                 # qwen2.5:1.5b, qwen2.5:7b, nomic-embed-text
pnpm rag:ingest infra/docs && pnpm dev
# ask "hi" twice (as two users, or twice): the second answer has "cached":true
psql "$DATABASE_URL" -c "select route, reason, cache_result, escalated from llm_calls order by created_at desc limit 5"
curl -H "Authorization: Bearer $ADMIN_TOKEN" localhost:3000/admin/usage/summary
# edit a file in infra/docs, run pnpm rag:ingest infra/docs again, ask the same question: a miss
```
