# mcp-kit

The shared shell of the MCP servers (ADR 0001): Streamable HTTP over Hono, the bearer-token check, the
Postgres client and migrations, and the helpers a tool handler uses.

- **Public API** (`index.ts`): `createMcpApp({ name, logger, verifier, tracer?, buildServer })`,
  `runTool(tool, body, onUnexpected)`, `jsonResult`, `errorResult`, `ForbiddenError`, `ToolError`,
  `requireCallerEmail`, `callerHasRole`, `createDb`, `runMigrations`, `createLogger`, `listen`, `exitOnSignals`.
- **Identity** comes only from the verified token whose `aud` is this server; 401 otherwise.
- **Tracing** (layer 8, `tracing.ts`): a `traceparent` header makes the server's spans children of the
  caller's span: `mcp.request` (with `mcp.method.name` and the tool name), `auth`, `mcp.tool <name>` (from
  `runTool`; `policy.decision` is `denied` when the service threw `ForbiddenError`) and `db.query` (the
  client from `createDb` is wrapped; SQL verb only, never text or values). The current span travels in an
  `AsyncLocalStorage` inside one request, the only implicit context in the repo (ADR 0005).
- **Depends on**: `@company-ai/contracts`, `oidc`, `telemetry`. **Owns tables**: none.
- **Test**: `pnpm vitest run --project mcp-kit` (`mcp-app.tracing.test.ts` for propagation);
  `integration/src/tracing.test.ts` shows API and server spans in one trace.
