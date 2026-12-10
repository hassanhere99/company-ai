# mcp-hr

The HR system as an MCP server (Streamable HTTP, `POST /mcp`). Same shape and rules as `apps/api`:
`core/` (config), `modules/` (one folder per feature, imports only through `index.ts`), `app.ts`
(the only wiring), `main.ts` (process entry). Its tables live in the Postgres schema **`hr`** with
their own `drizzle/` migrations and history table (`hr.__drizzle_migrations`).

| Tool                | Kind  | What it does                                                         |
| ------------------- | ----- | -------------------------------------------------------------------- |
| `get_leave_balance` | read  | Remaining days per leave type for the caller (from the token).       |
| `apply_leave`       | write | `{startDate, endDate, type, reason, idempotencyKey}` for the caller. |
| `get_salary`        | read  | `{employeeEmail}`: the monthly salary of anyone. **No authz yet.**   |
| `get_my_salary`     | read  | The caller's own monthly salary (no arguments).                      |

- **Authorization lives in the service** (layer 5): `get_salary` is for hr/admin or the person
  themselves; leave tools are self-service only (the caller is the employee; no argument names
  anyone else) and need a known role. A refusal is a `forbidden` tool error that never says whether
  the target exists.
- **Rules live in the service**, not only in the schema: end before start, dates in the past, no
  working days, casual over 2 days, and a request beyond the balance are all rejected. The
  balance check is one conditional `UPDATE` in the same transaction as the insert, so concurrent
  requests cannot overdraw it.
- **Idempotent writes**: `unique(employee_email, idempotency_key)`. The same key again returns the
  first result (`replayed: true`) and writes nothing; the same key with other arguments is refused.
- **Caller identity** comes only from the verified token (issuer, `aud=mcp-hr`, RS256/ES256); 401
  without one, and the API's own token or another server's token is refused. No identity header.
- **Config** (`core/config.ts`): `DATABASE_URL`, `OIDC_ISSUER`, `OIDC_JWKS_URL?`, `MCP_HR_AUDIENCE`
  (`mcp-hr`), `MCP_HR_PORT`
  (3101), `SEED_DEMO_DATA` (on outside production; ten people, including the CEO, the four people of the Keycloak realm and the intern
  `dev.user@acme.test`; people who already exist are left alone).
- **Run**: `pnpm dev` starts it with the API. It runs its own migrations at startup.
  Change a schema: `pnpm --filter @company-ai/mcp-hr db:generate`.
- **Test**: `pnpm test apps/mcp-hr` (real Postgres; the real MCP client over real HTTP).
- **Tracing** (layer 8): the server continues the caller's trace from the `traceparent` header (the API puts it on every tool call): spans `mcp.request`, `auth`, `mcp.tool <name>` (with `policy.decision` allowed/denied) and `db.query` (SQL verb only, no text or values). `OTEL_ENABLED`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_CAPTURE_CONTENT` as in `.env.example`.
- **Image** (layer 8): `apps/mcp-hr/Dockerfile`, built from the repository root; it bundles with `tsup` (`pnpm build`) and runs `node dist/main.js` as the `node` user. See `docs/DEPLOY.md`.
