# mcp-jira

The helpdesk as an MCP server (Streamable HTTP, `POST /mcp`). Same shape and rules as `apps/api`
(see `apps/mcp-hr/README.md` for the details they share). Its table lives in the Postgres schema
**`jira`**, with its own `drizzle/` migrations and history table. There is no real Jira.

| Tool              | Kind  | What it does                                                          |
| ----------------- | ----- | --------------------------------------------------------------------- |
| `create_ticket`   | write | `{summary, description, priority, idempotencyKey}`; ids are `ACME-n`. |
| `list_my_tickets` | read  | The caller's own tickets, newest first.                               |

- **Idempotent**: `unique(reporter_email, idempotency_key)` (tested, including 8 concurrent calls).
- **Caller identity is an INSECURE placeholder** (service token + claimed `X-User-Email`); layer 5
  replaces it with the user's verified token.
- **Config**: `DATABASE_URL`, `MCP_SERVICE_TOKEN`, `MCP_JIRA_PORT` (3102). Migrates itself at startup.
- **Test**: `pnpm test apps/mcp-jira`.
