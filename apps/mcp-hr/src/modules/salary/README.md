# salary

Monthly salaries and the MCP tools `get_salary` and `get_my_salary`.

- **Public API** (`index.ts`): `createSalaryService({ db, employees })` with `get(caller, email)`,
  `getMine(caller)` and `set(salary)`; `registerSalaryTools(mcp, { service, caller, logger })`.
- **Policy (layer 5, here, where the data is)**: `get` is allowed for the roles `hr` and `admin`, or
  when `email` is the caller's own. Otherwise `ForbiddenError`, with the same message whether or not
  the person exists. `getMine` needs only an identity. Roles come from the verified token.
- **Owns tables**: `hr.salaries`. Only `salary.repo.ts` queries it.
- **Depends on**: `employees`, `@company-ai/contracts`, `@company-ai/mcp-kit`.
- **Test**: through the tool, in `apps/mcp-hr/src/app.test.ts` and the integration test `integration/src/rbac.test.ts`.
