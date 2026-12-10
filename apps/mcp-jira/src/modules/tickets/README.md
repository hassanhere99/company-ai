# tickets

Helpdesk tickets and the MCP tools `create_ticket` and `list_my_tickets`.

- **Public API** (`index.ts`): `createTicketsService({ db })` with `create(email, input)` and
  `listMine(email)`; `registerTicketTools(mcp, { service, caller, logger })`.
- **Idempotent**: `unique(reporter_email, idempotency_key)`. The same key returns the first ticket
  (`replayed: true`); the same key with other content is refused.
- **Owns tables**: `jira.tickets` (ids shown as `ACME-<number>`). Only `tickets.repo.ts` queries it.
- **Depends on**: `@company-ai/contracts` (tool schemas), `@company-ai/mcp-kit`.
- **Caller** comes from the placeholder `X-User-Email` header (see the server README).
- **Test**: `pnpm test apps/mcp-jira/src/modules/tickets`.
