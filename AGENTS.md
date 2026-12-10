# AGENTS.md

Conventions for humans and coding agents. `CLAUDE.md` is a symlink to this file.
The spec is `docs/PLAN.md`; the "why" of the structure is in `docs/LAYER-0.md`.

## Stack

Node 22, TypeScript strict (+ `noUncheckedIndexedAccess`), pnpm workspaces, Hono, Drizzle +
Postgres 16/pgvector, Redis 7, zod, pino, Vitest, the official MCP SDK (Streamable HTTP), OpenTelemetry
(OTLP to Jaeger). Local models via Ollama; tests use fakes.

## Commands

| Command                                            | What it does                                                              |
| -------------------------------------------------- | ------------------------------------------------------------------------- |
| `pnpm install`                                     | install everything                                                        |
| `pnpm dev`                                         | API (:3000) and the three MCP servers (:3101-3103) with reload (`.env`)   |
| `pnpm build`                                       | bundle the API to `apps/api/dist`                                         |
| `pnpm lint`                                        | ESLint + Prettier check                                                   |
| `pnpm format`                                      | Prettier write                                                            |
| `pnpm typecheck`                                   | `tsc --noEmit` in every package                                           |
| `pnpm test`                                        | Vitest (needs Postgres + Redis; migrates `company_ai_test` once per run)  |
| `pnpm --filter @company-ai/mcp-hr db:generate`     | generate a migration for one MCP server (`mcp-jira`, `mcp-slack` too)     |
| `pnpm depcheck`                                    | dependency-cruiser architecture rules                                     |
| `pnpm eval [--provider fake\|ollama]`              | run the eval suites over HTTP; JSON scorecard + table (`evals/README.md`) |
| `pnpm eval:lock-hash`                              | hash of `evals/model-lock.json` (baselines are filed under it)            |
| `pnpm eval:gate --base origin/main`                | the model-change gate: a lock change needs a real baseline, no regression |
| `pnpm db:generate`                                 | generate a migration from `*.schema.ts` files                             |
| `pnpm db:migrate`                                  | apply migrations to `DATABASE_URL`                                        |
| `pnpm rag:ingest <dir> [--prune] [--force]`        | embed the markdown policy docs (try `infra/docs`) into the knowledge base |
| `docker compose -f infra/docker-compose.yml up -d` | Postgres, Redis, Ollama, Jaeger                                           |
| `scripts/pull-models.sh`                           | pull the Ollama models                                                    |

Before you finish any change: `pnpm lint && pnpm typecheck && pnpm test && pnpm depcheck`.

## Layout

```
apps/api/src/main.ts      process entry (config, logger, server, signals)
apps/api/src/ingest-cli.ts process entry for `pnpm rag:ingest`
apps/api/src/app.ts       composition root: the ONLY place modules are built and wired
apps/api/src/core/        shared kernel: config, db, redis, logger, errors, http. No business logic.
apps/api/src/modules/     one folder per feature
apps/api/drizzle/         all migrations (central by design)
apps/mcp-hr/              HR MCP server: tools get_leave_balance, apply_leave, get_salary; schema `hr`
apps/mcp-jira/            Jira MCP server: create_ticket, list_my_tickets; schema `jira`
apps/mcp-slack/           Slack MCP server: post_message; schema `slack`
                          (each MCP app has the same shape as the API: core/, modules/, app.ts,
                          main.ts, its own drizzle/ and README.md; it migrates itself at startup)
apps/web/                 one static chat page (no build step), served at / when WEB_DIR is set
apps/api/test/            vitest global setup (migrates the test DB)
packages/contracts/       types/schemas that cross an app boundary (SSE events, MCP tool schemas). No logic.
packages/oidc/            JWT verification (jose), known roles, and the fake OpenID provider for tests (`/testkit`)
packages/mcp-kit/         shared shell of the MCP servers: Streamable HTTP, db, migrations, request spans
packages/telemetry/       the narrow Tracer/Span interface, the one OpenTelemetry SDK file, OTEL_* env, in-memory testkit
evals/                    black-box eval suites, runner, model-lock.json and baselines, the model-change gate;
                          src/stack/ is the only code in it that may import apps (it starts the system to test)
integration/              black-box tests: the real API against the real MCP servers (the only place
                          that may import several apps)
infra/                    docker-compose (dev) and docker-compose.prod.yml, Caddyfile, `docs/` (the fake Acme policy
                          documents that get ingested), `secrets/*.env.example`
docs/                     PLAN.md, LAYER-N.md, DEPLOY.md, adr/
```

## Module map

| Module          | Purpose                                                                                                                                                                                                                     | Tables                            |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `health`        | `GET /health/live` (liveness), `GET /health/ready` (DB, Redis, MCP servers as optional/degraded). Module shape example.                                                                                                     | none                              |
| `llm`           | `LLMProvider` interface, `OllamaProvider` (streaming NDJSON), `FakeProvider`, typed errors.                                                                                                                                 | none                              |
| `conversations` | Conversations and their messages (prompt version/hash, context chunk ids, tool calls and results); per-user ownership.                                                                                                      | `conversations`, `messages`       |
| `prompts`       | Versioned system prompt templates (`templates/system.<v>.md`), strict `{{var}}` renderer, sha256 of the template.                                                                                                           | none                              |
| `identity`      | Who is calling (id, name, email, roles): verifies the OIDC bearer token, normalises its claims. Use `getCurrentUser(c)`.                                                                                                    | none                              |
| `auth`          | `rbac.yaml`: which tools each role is SHOWN to the model (validated at startup). A filter, not the security boundary.                                                                                                       | none                              |
| `rag`           | Knowledge-base generation (`kb_state`, bumped by every changing ingest). Ingest markdown docs (heading-aware chunks, embeddings, sha256 skip, quarantine of injected chunks), retrieve by cosine + role filter + min score. | `documents`, `chunks`, `kb_state` |
| `tools`         | MCP client: discovers tools (retries down servers), namespaced `hr.apply_leave`, read/write, runs calls, pending actions in Redis.                                                                                          | none (Redis)                      |
| `audit`         | Append-only `audit_log` of every tool-call decision (who, tool, redacted args, allowed/denied/error, api or server, request id).                                                                                            | `audit_log`                       |
| `guardrails`    | Injection scoring (normalise + weighted rules, EN/Roman Urdu/Hindi/Urdu), spotlight markers, canary, streaming PII redaction, optional LLM classifier. Pure, no tables.                                                     | none                              |
| `cache`         | Answer cache: exact (Redis) and semantic (pgvector), keyed by who may see the answer (roles, KB generation, prompt hash, language, model). One `cacheable` function decides.                                                | `semantic_cache`                  |
| `router`        | `route(turn)` picks `small` or `big` from explicit signals (greeting, length, action verbs and tools, retrieval score, conversation length). Pure, no tables.                                                               | none                              |
| `usage`         | `llm_calls`: one row per model call and per cache hit; `GET /admin/usage/summary` (admin only).                                                                                                                             | `llm_calls`                       |
| `limits`        | Per-user request token bucket and daily token budget (Redis), per-conversation lock. Fails open if Redis is down.                                                                                                           | none (Redis)                      |
| `chat`          | `POST /chat`, `POST /chat/confirm`: retrieve context, the tool loop, confirmation for write tools, stream SSE.                                                                                                              | none                              |
| `traces`        | `GET /admin/messages/:id/trace` (admin only): model, route, prompt, cache result, sources, tool calls, audit rows and the Jaeger link for one stored message. Reads other modules; never returns message text.              | none                              |

The MCP servers have their own modules (tables live in the server's Postgres schema):

| Server      | Module      | Purpose                                                                         | Tables                                   |
| ----------- | ----------- | ------------------------------------------------------------------------------- | ---------------------------------------- |
| `mcp-hr`    | `employees` | Who works at Acme (the key other HR modules use).                               | `hr.employees`                           |
| `mcp-hr`    | `leave`     | Balances and requests; `get_leave_balance`, `apply_leave` (rules + idempotent). | `hr.leave_balances`, `hr.leave_requests` |
| `mcp-hr`    | `salary`    | `get_salary` (hr/admin or own), `get_my_salary`. Policy in the service.         | `hr.salaries`                            |
| `mcp-jira`  | `tickets`   | `create_ticket` (idempotent), `list_my_tickets`.                                | `jira.tickets`                           |
| `mcp-slack` | `messages`  | `post_message` (idempotent). No real Slack: a row.                              | `slack.messages`                         |

Update these tables whenever you add a module.

## Module shape

```
modules/<name>/
  index.ts            PUBLIC API, the only file other modules may import
  <name>.service.ts   business logic, a factory: create<Name>Service({ ...deps })
  <name>.routes.ts    HTTP handlers (if any): create<Name>Routes(service) returns a Hono app
  <name>.repo.ts      all SQL for this module's tables
  <name>.schema.ts    Drizzle tables this module owns
  <name>.types.ts     zod schemas + inferred types
  <name>.service.test.ts  tests next to the code
  README.md           purpose, public API, depends on, owns tables, how to test (<=30 lines)
```

Files appear only when needed. Look at `modules/health` for a working example.

## The rules (enforced by `pnpm depcheck` where marked)

1. A module owns its data. Only its `*.repo.ts` touches its tables; others go through `index.ts`.
2. Import through `index.ts` only. Never `modules/rag/rag.repo`. (depcheck)
3. No cycles; direction is `traces -> {conversations, usage, audit, rag}`, `chat -> {tools, rag, prompts, cache, router, usage, limits, guardrails, llm, conversations}
-> auth -> core`. `core/` never imports `modules/`. (depcheck)
4. Define once, import everywhere. Never copy a type or function into a second module.
5. No `utils/`, `helpers/`, `common/` folders. Business meaning goes in a module, plain
   infrastructure goes in `core/`. (depcheck)
6. Explicit DI. Services are factories taking deps as arguments. Only `app.ts` wires them. Tests
   pass fakes directly. Modules depend on narrow interfaces (see how `health` takes probes).
7. Migrations are central in `apps/api/drizzle/`, generated from all `*.schema.ts`.

## Other conventions

- Config comes only from `core/config.ts` (zod-validated). Never read `process.env` elsewhere.
- Throw `AppError` for expected failures; `core/http.ts` turns it into the `ApiError` JSON body.
- Log with the request-scoped logger (`c.get('logger')`), not `console`.
- Relative imports end in `.js` (ESM + bundler resolution).
- No `any` without a comment explaining why. No `TODO` for core behaviour.
- Tests hit real Postgres/Redis; the LLM is always `FakeProvider` (from phase 1).
- Documents declare who may read them (`acl_roles` in frontmatter); retrieval filters by role in SQL.
  Retrieved text is data, never instructions: it goes in the fenced `<context>` block only.
- Embedding models need their own task prefixes and are not interchangeable: keep them in config
  next to the model name, and re-ingest after changing the model (retrieval refuses until you do).
- Guardrails: text from outside (chunks, tool outputs) is untrusted: scanned, wrapped in per-request markers,
  never obeyed. Guardrails are probabilistic; authorization is the wall. Audit entries hold rule ids and
  scores, never the text. Rules and test cases are data (`guardrails.rules.ts`, `redteam.cases.ts`,
  `benign.cases.ts`): add a case with every new rule.
- Never send raw error text to a client. Map it to a fixed message; log the real one.
- Tools: a tool is `read` only if its server says `readOnlyHint: true`; everything else is `write` and
  needs a human's approval (`POST /chat/confirm`). Write tools take an `idempotencyKey` and have a
  unique constraint on it. Tool arguments are zod schemas in `packages/contracts`, used by the server
  and the API. Business rules live in the MCP server's service, not only in the schema.
- Tool problems (bad arguments, errors, timeouts) go back to the model as tool results; tool output
  is capped before the model sees it, and the client only gets a summary of it.
- MCP caller identity comes only from a verified JWT whose `aud` is that server. The API never
  forwards the user's token (the MCP spec forbids token passthrough): it exchanges it per server
  (RFC 8693). There is no shared secret and no identity header. Authorization rules that matter
  live in each server's service layer; the API's `rbac.yaml` only filters what the model is shown.
- Tracing: spans are passed explicitly (`span.child(...)`), named after the OpenTelemetry GenAI conventions
  (`chat <model>`, `execute_tool <name>`), and hold decisions and ids, never prompt, answer, name or email text.
  Never register a global OpenTelemetry provider (Drizzle would export query parameters through it). Spans record
  `error.type`, not error messages. Store the trace id with anything an admin may later need to explain.
- Behaviour-changing settings (models, embed prefixes, router and cache thresholds, `RAG_MIN_SCORE`, prompt
  templates) live in `evals/model-lock.json`; config defaults read it. Editing a prompt template means updating
  `prompts.templatesSha256` (`pnpm eval:lock-hash --templates`), which changes the lock hash, which the CI gate
  holds to a real-model baseline. Every new Ollama call sets `num_ctx` and `num_predict` explicitly.
- Evals are black box: nothing in `evals/` outside `src/stack/` imports an app. A new rule, tool or guardrail
  gets a case in the suite it belongs to. A fake-model run only checks the pipeline: never cite it as model quality.
- Images: every app's `Dockerfile` is built from the repository root; a new runtime file (templates, SQL) must be
  copied in the Dockerfile and checked in `integration/src/deploy.test.ts`. Never assume a tool exists in an image.

## How to add a module

1. `mkdir apps/api/src/modules/<name>` and add the files from "Module shape" that you need.
2. Write the service as a factory with explicit deps; export only what others need from `index.ts`.
3. If it has tables: add `<name>.schema.ts`, run `pnpm db:generate`, review the SQL in
   `apps/api/drizzle/`, commit it. Only `<name>.repo.ts` queries them.
4. Wire it in `app.ts` (construct the service, `app.route('/<path>', create<Name>Routes(...))`).
5. Write `<name>.service.test.ts` with fakes for deps, plus a real-DB test if there is SQL.
6. Write the module `README.md` and add a row to the module map above.
7. Run `pnpm lint && pnpm typecheck && pnpm test && pnpm depcheck`.
