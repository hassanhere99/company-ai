# mcp-slack

Chat posting as an MCP server (Streamable HTTP, `POST /mcp`). Same shape and rules as `apps/api`
(see `apps/mcp-hr/README.md` for the details they share). There is no real Slack: a post is a row
in `slack.messages`, in the Postgres schema **`slack`** with its own `drizzle/` migrations.

| Tool           | Kind  | What it does                                           |
| -------------- | ----- | ------------------------------------------------------ |
| `post_message` | write | `{channel, text, idempotencyKey}` as the calling user. |

- **Idempotent**: `unique(author_email, idempotency_key)` (tested, including 8 concurrent calls).
- **Caller identity is an INSECURE placeholder** (service token + claimed `X-User-Email`); layer 5
  replaces it with the user's verified token.
- **Config**: `DATABASE_URL`, `MCP_SERVICE_TOKEN`, `MCP_SLACK_PORT` (3103). Migrates itself at startup.
- **Test**: `pnpm test apps/mcp-slack`.
