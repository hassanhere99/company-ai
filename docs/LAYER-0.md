# Layer 0: Foundation

There is no AI in this layer. It builds the ground the other eight layers stand on, and the main
job is to make the code easy to navigate for a person and for a coding agent.

## The problem it solves

Projects like this usually rot in a predictable way: a `utils/` folder fills up, services import each
other's internals, someone queries another feature's table "just this once", and after a month nobody
knows where a change belongs. Layer 0 sets the rules up front and makes the build fail when they are
broken.

## Feature modules, not layer folders

A common layout groups by technical type: `controllers/`, `services/`, `models/`. To change one
feature you touch four folders. Here each feature owns one folder:

```
modules/rag/   index.ts  rag.service.ts  rag.routes.ts  rag.repo.ts  rag.schema.ts  rag.types.ts  tests  README.md
```

Everything about RAG (HTTP, logic, SQL, tables, types, tests, docs) is in one place. You can read that
folder, or hand it to an agent, and have the full context. Only `index.ts` is public. The rest is free
to change.

## The rules, and how they are enforced

See `AGENTS.md` for the full list. The ones a tool checks are in `.dependency-cruiser.cjs`:

| Rule                               | What fails `pnpm depcheck`                                         |
| ---------------------------------- | ------------------------------------------------------------------ |
| Import through `index.ts`          | `modules/chat` importing `modules/rag/rag.repo.ts`                 |
| No cycles                          | any import loop                                                    |
| `core/` is the bottom layer        | a file in `core/` importing from `modules/`, `app.ts` or `main.ts` |
| No `utils/`, `helpers/`, `common/` | any file inside a folder with one of those names                   |

These were tried on purpose while building this layer: each violation was added, `depcheck` failed
with a message naming the file, and then it was removed.

CI runs the same command, so the rules are not just a convention.

## Dependency injection with plain factories

No framework. A service is a function that takes what it needs and returns an object:

```ts
const health = createHealthService({ checks: { database, redis } });
```

`app.ts` is the composition root, the only place that builds services and wires them together. A test
builds the same service with fakes and needs no container or mocking library. Note that `health` does
not import a database client. It receives two functions that resolve or reject. Modules should depend
on the narrowest thing they can.

## Request flow

```mermaid
flowchart LR
  C[client] --> H[core/http: request id, access log]
  H --> R[modules/health routes]
  R --> S[health service]
  S -->|probe| PG[(Postgres)]
  S -->|probe| RD[(Redis)]
  H -. thrown AppError .-> E[core/errors -> ApiError JSON]
```

## Files to read, in order

1. `apps/api/src/main.ts`, then `app.ts` (how it starts and how things are wired)
2. `apps/api/src/core/config.ts` (env validation that fails fast with every problem listed)
3. `apps/api/src/core/http.ts` and `errors.ts` (request id, error handler, graceful shutdown)
4. `apps/api/src/modules/health/` (the reference module, including its README and tests)
5. `.dependency-cruiser.cjs`

## Try it

```bash
docker compose -f infra/docker-compose.yml up -d
cp .env.example .env && pnpm install && pnpm db:migrate && pnpm dev
curl -i localhost:3000/health/ready      # 200
docker compose -f infra/docker-compose.yml stop redis
curl -i localhost:3000/health/ready      # 503, checks.redis.ok=false (details in the API log)
curl -i localhost:3000/health/live       # still 200: liveness never calls dependencies
```

## Migrations

All migrations live in `apps/api/drizzle/`, generated from every module's `*.schema.ts`. Postgres has
one schema history, so this is the one deliberate exception to "everything in the module". The first
migration only enables the `vector` extension. Note that `pnpm db:generate` needs at least one
`*.schema.ts` file to exist, so it starts working with the first module that owns a table (layer 1).

## Tradeoffs

- Strict boundaries mean a little more ceremony (an `index.ts` per module).
- dependency-cruiser sees imports, not SQL. "Only the repo touches the module's tables" is a code review
  rule, not a tool-checked one.
- The tests use the real Postgres and Redis, so they need those running. That is slower than mocks but
  catches real bugs (for example, the `vector` extension is asserted to exist).
