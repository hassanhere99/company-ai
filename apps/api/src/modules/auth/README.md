# auth

Authorization policy of the API: which tools may be **offered to the model** for which role.
(Authentication, "who are you", is `identity`.)

- **Public API** (`index.ts`): `createAuthService({ rbacFile })` -> `canUse(roles, tool)`;
  `RbacConfigError`.
- **`rbac.yaml`** maps each role (`intern`, `employee`, `hr`, `admin`) to tool names (`hr.get_salary`).
  Loaded and validated at startup: an unknown tool (not in `@company-ai/contracts`), an unknown role,
  a duplicate or a missing role stops the API and lists every problem. Several roles = the union.
  Path: `RBAC_FILE` (default `src/modules/auth/rbac.yaml`, relative to `apps/api`).
- **Not the security boundary.** The API uses this only to filter the tool list the model sees and to
  refuse (and audit) a call to a tool the user was never offered. Each MCP server verifies the
  caller's token and enforces its own policy; that is what stops a data leak (`docs/LAYER-5.md`).
- **Depends on**: `@company-ai/contracts`. **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/auth`.
