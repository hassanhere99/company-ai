# leave

Leave balances and requests, and the MCP tools `get_leave_balance` and `apply_leave`.

- **Public API** (`index.ts`): `createLeaveService({ db, employees, now? })` with `balance(email)`,
  `apply(email, input)`, `setBalances(email, balances)`; `registerLeaveTools(mcp, { service, caller, logger })`;
  `countWorkingDays`.
- **`apply` rules**: repeated key first (returns the original), then end >= start, start not in the
  past, at least one working day (Mon-Fri), casual at most 2 days, within the balance.
- **Owns tables**: `hr.leave_balances` (check: not negative), `hr.leave_requests`
  (`unique(employee_email, idempotency_key)`, checks on dates and days). Only `leave.repo.ts` queries them.
- **Depends on**: `employees` (a person must exist), `@company-ai/contracts` (tool schemas), `@company-ai/mcp-kit`.
- **Test**: `pnpm test apps/mcp-hr/src/modules/leave` (including concurrent identical and competing requests).
