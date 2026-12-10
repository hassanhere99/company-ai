# audit

The append-only record of every tool-call decision: who (the token's `sub`, roles), which tool,
with what (redacted) arguments, what was decided (`allowed`, `denied`, `error`), **where** it was
decided (`api`: the role filter or the human's answer; `server`: the MCP server's own policy) and the
request id. Written by `chat`; read by people investigating ("who asked for the CEO's salary?").

- **Public API** (`index.ts`): `createAuditService({ db, logger })` with `record(entry)` and
  `listByUser(sub, limit?)`, `listByTrace(traceId)`; `redactArgs`; types `AuditEntry`, `AuditRecord`.
- **Redaction** (`audit.redact.ts`): applied inside `record`, so a caller cannot forget it. Secret-looking
  keys (`password`, `token`, `apiKey`, ...) lose their value, free-text fields (`reason`, `description`,
  `text`, ...) keep only their length, other strings are cut at 200 characters. Emails, channels, dates
  stay: the log must say whose salary was looked up.
- **`trace_id`** (layer 8): the request's trace id, so a decision can be found from a trace and the other way round.
- **Append-only**: the repo has no update or delete, the service has no such method, and migration
  `0007` revokes UPDATE/DELETE/TRUNCATE from PUBLIC and adds triggers that refuse them even for the
  table owner. (A superuser can still drop the triggers. Ship the table to a store the app cannot touch
  for real tamper evidence.)
- **A failed write** is logged at error level with the request id and does not break the chat (see
  `docs/LAYER-5.md`, tradeoffs).
- **Depends on**: `core`. **Owns tables**: `audit_log`.
- **Test**: `pnpm test apps/api/src/modules/audit` (needs Postgres).
