# Company AI

An internal assistant for a fictional company ("Acme") that grows from one API call into a
production-shaped agent: system prompt, RAG, MCP tools, RBAC, guardrails, caching and evals. Each
layer is one stacked PR with its own write-up in `docs/LAYER-N.md`.

Everything runs for free: local models through Ollama, and tests use a deterministic fake LLM, so
CI needs no API key and no GPU.

- Plan and spec: [docs/PLAN.md](docs/PLAN.md)
- Conventions for people and agents: [AGENTS.md](AGENTS.md)
- Layer docs: [docs/LAYER-0.md](docs/LAYER-0.md) (foundation), [docs/LAYER-1.md](docs/LAYER-1.md)
  (the API call), [docs/LAYER-2.md](docs/LAYER-2.md) (system prompt),
  [docs/LAYER-3.md](docs/LAYER-3.md) (RAG), [docs/LAYER-4.md](docs/LAYER-4.md) (MCP tools); more land
  with each PR

## Quickstart (laptop, no GPU)

Needs Node 22, pnpm 10 and Docker.

```bash
pnpm install
cp .env.example .env
docker compose -f infra/docker-compose.yml up -d    # postgres, redis, ollama, jaeger
pnpm db:migrate                                     # vector extension + chat tables
pnpm dev                                            # API on :3000 and the MCP servers on :3101-3103
curl localhost:3000/health/ready                    # {"status":"ok", ...}
open http://localhost:3000                          # the chat page (layer 1)
```

Models are only needed from layer 1 onward. Without a GPU, the 1.5b model is comfortable and the 7b
model is slow but works:

```bash
scripts/pull-models.sh        # qwen2.5:1.5b, qwen2.5:7b, nomic-embed-text (about 6 GB)
pnpm rag:ingest infra/docs    # layer 3: load the Acme policy documents (needs nomic-embed-text)
```

## Checks

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm depcheck
```

Tests need Postgres and Redis running (the compose file provides both) and use the
`company_ai_test` database, which is migrated automatically once per run.
