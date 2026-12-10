# ADR 0005: tracing lives in `packages/telemetry`, not only in `apps/api/src/core`

Status: accepted (layer 8). Refines `PLAN.md` PR 8, which says the tracer is created in `core/telemetry.ts`.

## Context

The plan wants the API and the MCP servers to produce spans of one trace. The MCP servers are separate
apps and an app never imports another app (`depcheck`), so a tracer that exists only in
`apps/api/src/core` cannot be used by `mcp-kit` or the servers. Copying it would break "define once".

## Decision

1. `packages/telemetry` holds the narrow `Tracer` / `Span` interface, the no-op tracer, the one file that
   imports the OpenTelemetry SDK (`sdk.ts`), the env schema (`OTEL_*`) and an in-memory tracer for tests
   (`@company-ai/telemetry/testkit`).
2. `apps/api/src/core/telemetry.ts` is still where the API's tracer is created (`createApiTracer(config)`).
   `mcp-kit` and each MCP server's composition root do the same for their own service name.
3. Spans are passed explicitly (`span.child(...)`). There is no `AsyncLocalStorage` in the API: a streamed
   answer is an async generator consumed after the HTTP handler returned, which is where implicit
   context goes wrong. The one exception is `mcp-kit`, where a request is a single awaited call and the
   database client needs to know its parent span without every repo taking a parameter.
4. The SDK is used through `TracerProvider` of `@opentelemetry/sdk-trace` (the package that replaced the
   deprecated `sdk-trace-base` / `sdk-trace-node`) and the OTLP/HTTP exporter. Nothing is registered
   globally, so tests can run several tracers in one process.
5. Span names of the two GenAI spans follow the GenAI conventions (`chat <model>`,
   `execute_tool <tool>`), not the stage labels of the plan (`llm.chat`, `tool.call`).
6. Spans never carry an error message (only `error.type`), the text of a question or answer, or a name or
   email. `OTEL_CAPTURE_CONTENT=true` adds redacted text and is refused when `NODE_ENV=production`.
7. The API ignores an incoming `traceparent`: a browser must not choose our trace ids. The MCP servers
   accept one, because their only caller is the API holding a token made for them.

## Consequences

- One more workspace package; `apps/api` bundles it (`tsup` `noExternal`).
- The OpenTelemetry GenAI conventions are experimental; attribute names are constants in
  `packages/telemetry/src/genai.ts`, checked against `@opentelemetry/semantic-conventions` 1.45.0.
