# mcp-slack

Chat posting as an MCP server (Streamable HTTP, `POST /mcp`). Same shape and rules as `apps/api`
(see `apps/mcp-hr/README.md` for the details they share). There is no real Slack: a post is a row
in `slack.messages`, in the Postgres schema **`slack`** with its own `drizzle/` migrations.

| Tool           | Kind  | What it does                                           |
| -------------- | ----- | ------------------------------------------------------ |
| `post_message` | write | `{channel, text, idempotencyKey}` as the calling user. |

- **Idempotent**: `unique(author_email, idempotency_key)` (tested, including 8 concurrent calls).
- **Caller identity** comes only from the verified token (issuer, `aud=mcp-slack`); 401 otherwise.
- **Policy** (invented for this project, in `messages.service.ts`): interns may not post to
  `#general`; only hr and admin may post to `#announcements` (`forbidden`).
- **Config**: `DATABASE_URL`, `OIDC_ISSUER`, `OIDC_JWKS_URL?`, `MCP_SLACK_AUDIENCE`, `MCP_SLACK_PORT` (3103). Migrates itself at startup.
- **Test**: `pnpm test apps/mcp-slack`.
- **Tracing** (layer 8): the server continues the caller's trace from the `traceparent` header (the API puts it on every tool call): spans `mcp.request`, `auth`, `mcp.tool <name>` (with `policy.decision` allowed/denied) and `db.query` (SQL verb only, no text or values). `OTEL_ENABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_CAPTURE_CONTENT` as in `.env.example`.
- **Image** (layer 8): `apps/mcp-slack/Dockerfile`, built from the repository root; it bundles with `tsup` (`pnpm build`) and runs `node dist/main.js` as the `node` user. See `docs/DEPLOY.md`.
