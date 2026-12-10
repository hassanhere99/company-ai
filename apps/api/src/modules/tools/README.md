# tools

The MCP **client** side: finds the tools on the MCP servers, offers them to the model, runs them
safely, and holds write actions until a human approves. The tool loop itself lives in `chat`.

- **Public API** (`index.ts`): `createToolsService({ servers, serviceToken, redis, logger, timeoutMs,
outputMaxChars, confirmTtlSeconds, retryMs })` with
  - `start()` / `stop()`: discover tools from every server once (a down server is logged, the API
    still starts) and retry the down ones in the background every `retryMs`.
  - `definitions()`: tools for the model, named `<server>.<tool>` (`hr.apply_leave`). The
    `idempotencyKey` argument is hidden from the model; the API adds it.
  - `prepare(call, canUse?)`: finds the tool and validates the arguments with the zod schema from
    `@company-ai/contracts`, before any request. A bad call becomes an outcome, not an exception; a
    tool `canUse` refuses is a `forbidden` outcome (and is not listed in "no such tool" messages).
  - `run(tool, args, { userToken, requestId?, idempotencyKey?, signal? })`: exchanges the user's token
    for one with the server's audience, then calls the server (Streamable HTTP via
    `@modelcontextprotocol/sdk`) with a timeout (`TOOL_TIMEOUT_MS`). Always returns a `ToolOutcome`:
    `content` for the model (cut to `TOOL_OUTPUT_MAX_CHARS` with a marker), `summary` for the client
    (never the raw data), and `failure` (`unknown_tool`, `invalid_arguments`, `timeout`, `tool_error`,
    `unavailable`). Raw error text (hosts, ports) is logged, never returned.
  - `status()`: per-server `{ name, ok, toolCount }`, for `/health/ready`.
  - `kindOf(name)`: `'read' | 'write'`, or undefined for an unknown tool (the router counts them).
  - `pending`: `create(...)`, `peek(actionId, userId)` (same checks as `consume`, changes nothing:
    the confirm flow peeks, takes the conversation lock, then consumes) and `consume(actionId, userId)`.
- **Names**: registry names are `<server>.<tool>`; models see `<server>__<tool>` (translated by
  `llm`, see its README). Discovery skips, with a warning, any tool whose wire name is invalid
  (`^[a-zA-Z0-9_-]{1,64}$`), not reversible, or equal to one already kept. Text written to the model
  (errors, "no such tool") uses the wire name.
- **Read or write**: a tool is `read` only if its server says `readOnlyHint: true`. Anything else,
  including a tool with no annotations, is `write` (fail safe).
- **Pending actions** (`tools.pending.ts`): stored in Redis for `TOOL_CONFIRM_TTL_SECONDS` (300),
  bound to user + conversation + tool + sha256 of the canonical arguments. `consume` is one Lua script:
  look up, check the user, delete, leave a "used" marker. Concurrent consumers: exactly one wins. A
  stranger gets `not_found` and does not use the action up; a second use gets `already_used`.
- **Caller identity is token exchange, not passthrough** (`identity.exchange.ts`, see ADR 0002): each
  call swaps the user's API token for a short-lived token with `aud=mcp-<server>` (same subject and
  roles), cached per (user token, audience) until shortly before it expires. Tool discovery at
  startup has no user, so it uses the API's own client credentials, exchanged the same way.
- **Depends on**: `llm` (the `ToolDef` type), `core` (redis, logger, config types).
  **Owns tables**: none (Redis keys `tools:pending:*`, `tools:used:*`).
- **Test**: `pnpm test apps/api/src/modules/tools` (real MCP servers on random ports via
  `test/fake-mcp.ts`, real Redis).
