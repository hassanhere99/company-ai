# employees

Who works at Acme, as the HR system knows it. Other HR modules refer to a person by `email`.

- **Public API** (`index.ts`): `createEmployeesService({ db })` with `find(email)` and
  `upsert(employee)`; type `Employee` (`email`, `fullName`, `title`). Emails are stored lower-case.
- **Depends on**: `@company-ai/mcp-kit` (db). **Owns tables**: `hr.employees`.
- **No MCP tools** of its own: `leave` and `salary` use it to check that a person exists.
- **Test**: `pnpm test apps/mcp-hr/src/modules/employees` (needs Postgres).
