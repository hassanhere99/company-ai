# mcp-jira

The helpdesk as an MCP server (Streamable HTTP, `POST /mcp`). Same shape and rules as `apps/api`
(see `apps/mcp-hr/README.md` for the details they share). Its table lives in the Postgres schema
**`jira`**, with its own `drizzle/` migrations and history table. There is no real Jira.

| Tool              | Kind  | What it does                                                          |
| ----------------- | ----- | --------------------------------------------------------------------- |
| `create_ticket`   | write | `{summary, description, priority, idempotencyKey}`; ids are `ACME-n`. |
| `list_my_tickets` | read  | The caller's own tickets, newest first.                               |

- **Idempotent**: `unique(reporter_email, idempotency_key)` (tested, including 8 concurrent calls).
- **Caller identity** comes only from the verified token (issuer, `aud=mcp-jira`); 401 otherwise.
- **Policy** (invented for this project, in `tickets.service.ts`): interns may not open
  high-priority tickets (`forbidden`).
- **Config**: `DATABASE_URL`, `OIDC_ISSUER`, `OIDC_JWKS_URL?`, `MCP_JIRA_AUDIENCE`, `MCP_JIRA_PORT` (3102). Migrates itself at startup.
- **Test**: `pnpm test apps/mcp-jira`.
- **Tracing** (layer 8): the server continues the caller's trace from the `traceparent` header (the API puts it on every tool call): spans `mcp.request`, `auth`, `mcp.tool <name>` (with `policy.decision` allowed/denied) and `db.query` (SQL verb only, no text or values). `OTEL_ENABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_CAPTURE_CONTENT` as in `.env.example`.
- **Image** (layer 8): `apps/mcp-jira/Dockerfile`, built from the repository root; it bundles with `tsup` (`pnpm build`) and runs `node dist/main.js` as the `node` user. See `docs/DEPLOY.md`.
