# salary

Monthly salaries and the MCP tool `get_salary`.

- **Public API** (`index.ts`): `createSalaryService({ db, employees })` with `get(email)` and
  `set(salary)`; `registerSalaryTools(mcp, { service, logger })`.
- **Known gap, on purpose (layer 4)**: `get` never asks who is calling. Any caller with the service
  token can read anyone's salary. Layer 5 adds the check here, in the server that owns the data.
- **Owns tables**: `hr.salaries`. Only `salary.repo.ts` queries it.
- **Depends on**: `employees`, `@company-ai/contracts`, `@company-ai/mcp-kit`.
- **Test**: through the tool, in `apps/mcp-hr/src/app.test.ts` (the labelled known-gap test).
