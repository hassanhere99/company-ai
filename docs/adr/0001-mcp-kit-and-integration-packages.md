# ADR 0001: a shared `mcp-kit` package and an `integration` package

Status: accepted (layer 4). Deviates from the "Repo layout" in `PLAN.md`, which lists only
`packages/contracts` and says each MCP server has its own `core/`.

## Context

Layer 4 adds three MCP servers. Each must have the same module shape and rules as `apps/api`, and
own its data. Three things are identical in all three and are not business logic: the HTTP shell
that speaks Streamable HTTP and checks the service token, the Postgres connection and migration
runner (with a per-schema history table), and the process start/stop code.

The tests also need to run the real API against the real servers, which means importing several
apps in one test file.

## Decision

1. **`packages/mcp-kit`**: pure infrastructure shared by the MCP servers (HTTP shell, caller
   header, tool result helpers, db and migrations, logger). No business meaning, so it fits the
   "pure infrastructure" side of rule 5. Each server still has its own `core/` (config) and
   `modules/`, and its own tables and migrations. Copying the shell three times would have broken
   rule 4 ("define once"), and it is the part most likely to be changed in layer 5 (token
   verification), so one copy is also the safer place to change it.
2. **`integration/`**: a workspace package with black-box tests that start the servers and the API
   in one process. It is the only place allowed to import apps.
3. **Boundaries enforced by dependency-cruiser**: `apps-are-independent` (an app never imports
   another app) and `packages-must-not-import-apps`.
4. Each app exposes a tiny `src/index.ts` (and `apps/api` a `./testkit` export for the SSE test
   helpers) so `integration/` imports by package name, not by path.

## Consequences

- A change to the MCP shell touches one package and is tested once (`mcp-kit`'s own tests).
- A server cannot silently depend on another server's code or tables.
- `integration/` is slower than unit tests (real Postgres, Redis and HTTP) but is where the claims of
  the layer (one row, one approval, one 404) are proven.
