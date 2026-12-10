# Layer 8: observability and evals

Layer 7 ended with a silent regression: someone swaps `MODEL_SMALL` for a cheaper model, every test stays
green, answers get worse. This layer adds the two things that notice: traces (what happened to this request)
and evals (is the assistant still good), and a gate that holds a model change to evidence.

```mermaid
flowchart LR
  R[HTTP request] --> I[identity] --> L[limits] --> G[guardrails.input] --> C[cache.lookup]
  C -- miss --> RAG[rag.retrieve] --> RT[router] --> M["chat model"] --> T["execute_tool"] --> M
  M --> GO[guardrails.output] --> CS[cache.store]
  T -. traceparent .-> MCP[MCP server: mcp.request, auth, mcp.tool, db.query]
  R -. X-Trace-Id .-> Jaeger[(Jaeger)]
  EV["pnpm eval (HTTP only)"] --> R
  LOCK[model-lock.json] --> GATE{model-change gate} --> BASE[evals/baselines/hash.json]
```

## Read the code in this order

1. `packages/telemetry/src/tracer.ts`, `sdk.ts`: the narrow `Tracer`/`Span` interface and the OTel behind it.
2. `apps/api/src/core/http.ts`: the root span and `X-Trace-Id`. `modules/chat/chat.service.ts`, `chat.loop.ts`: the child spans.
3. `packages/mcp-kit/src/mcp-app.ts`, `tracing.ts`: the server side of `traceparent`.
4. `apps/api/src/modules/traces/`: `GET /admin/messages/:id/trace`.
5. `evals/suites/*.yaml`, `evals/src/runner.ts`, `assertions.ts`: the evals.
6. `evals/model-lock.json`, `src/lock.ts`, `src/gate.ts`, `baselines/`: the gate.
7. `docs/DEPLOY.md`: running it for real.

## Traces, logs, metrics

Logs say what a process decided, one line at a time. Metrics count things across requests and cannot say
why one request was slow. A trace is one request across processes: the API span, the model call, the tool
call and the SQL it caused in the HR server share a trace id (the `traceparent` header). This repository
has traces and logs; it has no metrics (see the last section).

Spans follow the OpenTelemetry GenAI conventions: `chat <model>` and `execute_tool <name>` with
`gen_ai.operation.name`, `gen_ai.request.model`, `gen_ai.usage.*_tokens`, `gen_ai.tool.name`. They carry
decisions, not text: cache result, route and reason, retrieval top score and chunk ids, guardrail rule ids,
tool decision. **No prompt, answer or user data is in a span**: traces are kept longer and read by more
people than conversations. `OTEL_CAPTURE_CONTENT=true` adds redacted text for debugging and the app refuses
to start with it when `NODE_ENV=production`. We never register a global OTel provider: Drizzle emits its own
spans through the global tracer, query parameters included, and a global provider would export them.

`X-Trace-Id` comes back on every response; messages, `llm_calls` and `audit_log` store it; an admin gets
the story of any answer from `GET /admin/messages/:id/trace` (model, route, prompt hash, cache result,
sources, tool calls, audit rows, Jaeger link, never message text).

## Evals are not tests

A test says "this code does what I meant" and runs against a scripted model, so it can never say "the
model got worse". An eval runs the finished system over HTTP, as a client, and scores what comes back.
Seven suites, 68 cases: `grounding`, `unknown-refusal`, `rbac`, `injection`, `tool-selection`,
`multilingual`, `cache-safety`, as alice, bob, carol and dave. The output is a JSON scorecard and a table.
`--judge` asks a local Ollama if grounded answers are supported by the documents they cite. It is advisory:
a judge model prefers longer, fluent answers, agrees too easily, differs from model to model, and a small
one is a weak one. Nothing gates on it.

## The model-change gate (and what CI cannot do)

`evals/model-lock.json` pins what changes behaviour: both models, the embedding model and prefixes, the router
thresholds, the cache threshold, `RAG_MIN_SCORE`, and a hash of the prompt templates (a test fails if a
template changed and the lock did not). The API's config defaults come from it. `pnpm eval:lock-hash` names a
lock; `evals/baselines/<hash>.json` is the scorecard of a REAL-model run for that lock. The CI job `model-gate`
fails a lock change that arrives with no baseline, with a fake or provisional one, or whose baseline is more
than `evals/gate.json`'s tolerance (5 points) below the previous baseline on any suite.

Be clear about what that is. CI has no GPU: it cannot run a 7B model, so it cannot measure a model. It can only
refuse a change that comes without evidence. The evidence is made by a person (`--write-baseline`) and
reviewed in the PR. `evals-pipeline` in CI runs the same suites against a SCRIPTED model: that checks the
pipeline (auth, RBAC, cache scope, guardrails, tools, the runner), never quality. The shipped baseline is
`provider: fake, provisional: true`: it lets the gate pass today and makes it demand a real run before the next
model change. The weekly workflow `evals-real-model.yml` runs a 1.5b model on a CPU runner (7B is too slow
there, so `MODEL_BIG` is overridden and the scorecard records it): a canary, never a baseline. Flipped from
layer 7: with the scripted "worse model" the grounding suite fails (`evals/src/stack/stack.test.ts`), and the
gate rejects the same change.

## Try it with real models

```sh
docker compose -f infra/docker-compose.yml up -d postgres redis ollama jaeger keycloak
scripts/pull-models.sh                         # qwen2.5:1.5b, qwen2.5:7b, nomic-embed-text
pnpm eval --provider ollama --out evals-out/real.json
pnpm eval --provider ollama --write-baseline   # replaces the provisional baseline; commit the file
```

A trace: `pnpm dev`, ask a question in the page, open <http://localhost:16686>, service `company-ai-api`.
`curl -si` any `/chat` call to read `X-Trace-Id`.

## Tradeoffs

- Explicit span passing (`span.child()`), not implicit context: more typing, no hidden state. The one
  exception is a per-request store inside mcp-kit.
- The API ignores an inbound `traceparent` (a client must not choose our trace ids); MCP servers honour it.
- `refused` is inferred by a client (no model tokens, not cached): an input block and an output-side
  refusal that costs no tokens look the same.
- Evals run the stack in one process on a scratch database (ADR 0006): fast and hermetic, but not the
  container topology.
- A fake-model run is 100% by construction. A drop is a pipeline bug; a pass proves nothing about a model.

## What this system still does not do

| Limit                                                                         | Next step                                        |
| ----------------------------------------------------------------------------- | ------------------------------------------------ |
| Multi-turn injection: only the latest message is scanned (L6)                 | scan the conversation window, score across turns |
| Heuristic guardrails miss paraphrases (held-out set: 50% blocked) (L6)        | a real classifier, tuned on a held-out set       |
| Hex and rot13 are not decoded; the system prompt can leak by paraphrase (L6)  | decode more, add a leak classifier               |
| Cache stampede: simultaneous identical questions all miss (L7)                | single-flight per cache key                      |
| Limits fail open if Redis is down; audit fails open (L5, L7)                  | fail closed for writes, alert on the failure     |
| The daily token budget is charged after the request, so it can overshoot (L7) | reserve before, settle after                     |
| Thresholds (RAG, router, cache) are guessed, not tuned (L3, L7)               | sweep them against the evals, pin the winner     |
| No BFF: the web token lives in page memory, exposed to XSS (L5)               | a backend-for-frontend with an HttpOnly session  |
| The token-exchange cache is in memory, per process (L5)                       | a shared cache, or short-lived exchanges         |
| Revocation is not instant: a token lives until it expires (L5)                | introspect sensitive calls, shorten lifetimes    |
| Stale documents: nothing re-ingests on change (L3)                            | a watcher or scheduled ingest, with `--prune`    |
| HNSW with an ACL filter can return fewer than k (L3)                          | pgvector `hnsw.iterative_scan` (0.8+)            |
| Small models pick the wrong tool or skip one (L4, evals)                      | grow `tool-selection`, escalate on tool errors   |
| A timed-out write may have happened (L4)                                      | read-after-write check, show the user the status |
| Confirmations live only in Redis (L4)                                         | persist pending actions                          |
| A long chat loses its beginning (L1, L2)                                      | summarise old turns                              |
| Retrieval embeds follow-ups alone (L3)                                        | query rewriting                                  |
| No metrics, no alerts, one VM, no failover (L8, DEPLOY)                       | Prometheus/OTel metrics, alert rules, replicas   |
| The baseline is only as good as its 68 cases and one judge-free score         | more cases from real traffic (with consent)      |
