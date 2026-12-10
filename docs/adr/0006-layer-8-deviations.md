# ADR 0006: where layer 8 differs from the plan

Status: accepted (layer 8). Each point below is a place `PLAN.md` PR 8 says one thing and the code does another.
`packages/telemetry` (instead of only `core/telemetry.ts`) is ADR 0005.

## Decisions

1. **Span names follow the GenAI conventions, not the plan's labels.** The plan lists `llm.chat` and
   `tool.call`; the same plan says LLM spans follow the GenAI conventions, which name them `chat <model>` and
   `execute_tool <tool>`. We chose the convention, so a trace viewer that knows it groups them correctly. The
   other plan names (`limits`, `guardrails.input`, `cache.lookup`, `rag.retrieve`, `router`, `guardrails.output`,
   `cache.store`) are used as written.
2. **One migration, `0013_trace-ids`, not one per module.** Each owning module's schema file gained its
   columns (`trace_id` on messages, `llm_calls`, `audit_log`; `model` and `route` on messages), but the API has
   one central `drizzle/` folder by design (AGENTS.md), so drizzle-kit wrote one migration.
3. **The eval stack runs in one process.** The real-model workflow does not start the API and the MCP servers as
   separate processes: `pnpm eval` starts them (and a test identity provider) in-process on real sockets, with
   a scratch database. It removes ports, start-up ordering and a shell script from the thing under test, and
   keeps `--provider fake` and `--provider ollama` identical. It does not test the container topology; the
   `docker-build` job and `docs/DEPLOY.md` cover the images.
4. **`refused` is inferred from outside.** The runner is black-box, and a guardrail block is a normal 200 answer.
   A client can see that no model wrote it (zero tokens, not a cache hit). It cannot tell an input block from any
   other zero-token answer; the cache-safety and injection suites are written so that is enough.
5. **The MCP servers are bundled like the API.** They ran with `tsx` (a dev dependency). A production image has
   no dev dependencies, so each now has a `tsup` build and `start` is `node dist/main.js`. The third-party
   packages that `mcp-kit` imports are listed in each app's `dependencies`, so they stay external and are
   installed by `pnpm deploy --prod` (bundling `pino` broke at runtime).
6. **`evals/model-lock.json` is imported by the API.** The gate needs one file that is the truth, and "config
   defaults come from it" means `apps/api` reads it. `depcheck` has an explicit exception for that one file;
   nothing else may import `evals/`.

## Consequences

The gate and the eval pipeline are real code with tests, but the evidence they guard (a real-model baseline) has
to be produced by a person. The shipped baseline is provisional until someone does.
