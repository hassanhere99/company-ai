# traces

"Why did it say that?" for one stored message, for administrators. Reads what the other modules
recorded (messages, `llm_calls`, `audit_log`, chunk titles) through their public APIs; owns no table.

- **Public API** (`index.ts`): `createTracesService({ conversations, usage, audit, rag, jaegerUiUrl })` with
  `forMessage(id)`, and `createTracesRoutes(service)`: `GET /admin/messages/:id/trace` (admin role only:
  403 otherwise, 400 for a non-UUID, 404 for an unknown id).
- **Returns**: model, router tier, prompt version and hash, whether the text was replayed from the cache,
  the cache result of the request, the sources (title and heading, citation order), tool calls with the
  decision the audit log has for each, the request's model calls (an escalation is a second row), the
  audit rows (arguments redacted) and `jaegerUrl` (`JAEGER_UI_URL/trace/<traceId>`).
- **Never returns** the text of any message. An answer cited chunks that were since replaced: their ids are
  listed under `missingChunkIds`. A message stored without tracing has `traceId: null` and no Jaeger link;
  model, route, prompt and sources are still there.
- **Depends on**: `conversations`, `usage`, `audit`, `rag`, `identity`, `core`. **Owns tables**: none.
- **Test**: `pnpm vitest run --project api src/modules/traces` (real Postgres).
