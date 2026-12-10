# Company AI

An internal assistant for a fictional company ("Acme"), built in eight stacked layers from one API call
to a production-shaped agent: system prompt, RAG, MCP tools, login and roles, guardrails, cache and
router, and finally traces and evals. Each layer is one PR with a write-up in `docs/LAYER-N.md`.

Everything runs for free: local models through Ollama, and the tests use a deterministic fake model, so
CI needs no API key and no GPU. The one thing CI cannot do is measure a real model; layer 8 is honest about that.

```mermaid
flowchart TD
  U[Browser: log in with Keycloak, PKCE] -->|bearer token| API
  subgraph API[apps/api: one request]
    direction TB
    ID[identity: verify token, roles] --> LIM[limits: rate, daily tokens, one turn per chat]
    LIM --> GIN[guardrails.input: injection score]
    GIN --> CL{cache.lookup: scoped by roles}
    CL -- miss --> RAG[rag.retrieve: pgvector, ACL filter, min score]
    RAG --> RT[router: small or big model]
    RT --> LLM[chat model via Ollama] <--> TOOL[tools: RBAC filter, confirm writes]
    LLM --> GOUT[guardrails.output: redact, canary]
    GOUT --> CS[cache.store] --> SSE[stream answer, citations]
    CL -- hit --> SSE
  end
  TOOL -->|exchanged token + traceparent| MCP[mcp-hr, mcp-jira, mcp-slack: each re-checks policy, own schema]
  API -.->|spans| J[(Jaeger)]
  MCP -.->|spans| J
  EV[pnpm eval: black-box suites] --> API
  LOCK[evals/model-lock.json + baselines] --> GATE[model-change gate in CI]
```

## How to read this repo

1. [docs/LAYER-0.md](docs/LAYER-0.md) to [docs/LAYER-8.md](docs/LAYER-8.md), in order. Each says what the layer adds, what it
   does not solve, and which test shows it. The last section of LAYER-8 collects every known limit.
2. [AGENTS.md](AGENTS.md): the rules (module boundaries, no cycles, factory DI wired only in `app.ts`) and the module map.
3. `apps/api/src/app.ts` (the one place everything is wired), then `modules/chat` (the pipeline above).
4. `packages/mcp-kit`, `apps/mcp-hr` (how a tool server enforces its own policy), `integration/` (the real
   stack end to end), `evals/` (the suites and the gate), [docs/DEPLOY.md](docs/DEPLOY.md), [docs/adr/](docs/adr).
   [docs/PLAN.md](docs/PLAN.md) is the original plan.

## Quickstart (laptop, no GPU)

Needs Node 22, pnpm 10 and Docker.

```bash
pnpm install
cp .env.example .env
docker compose -f infra/docker-compose.yml up -d    # postgres, redis, ollama, jaeger, keycloak
pnpm db:migrate                                     # vector extension + chat tables
pnpm dev                                            # API on :3000 and the MCP servers on :3101-3103
curl localhost:3000/health/ready                    # {"status":"ok", ...}
open http://localhost:3000                          # the chat page
open http://localhost:16686                         # Jaeger: one trace per question
```

The chat page sends you to Keycloak: log in as `alice` (intern), `bob` (employee), `carol` (hr) or `dave`
(admin), password `<name>-dev-password`. Keycloak takes about a minute to start. To work without it set
`AUTH_MODE=dev` and `MCP_SERVERS=[]` in `.env` (the MCP servers need real tokens).

Models are needed from layer 1 onward. Without a GPU the 1.5b model is comfortable and the 7b model is
slow but works:

```bash
scripts/pull-models.sh        # qwen2.5:1.5b, qwen2.5:7b, nomic-embed-text (about 6 GB)
pnpm rag:ingest infra/docs    # load the Acme policy documents (needs nomic-embed-text)
pnpm eval --provider ollama   # score the real models over HTTP (slow on CPU)
```

## Checks

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm depcheck
pnpm eval                     # the suites against a scripted model: checks the pipeline, not a model
pnpm eval:gate                # the model-change gate (CI runs it with --base)
```

Tests need Postgres and Redis running (the compose file provides both) and use the `company_ai_test`
database, which is migrated automatically once per run. `pnpm eval` makes its own scratch database.
