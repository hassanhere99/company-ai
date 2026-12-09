# identity

Who is making this request. **Placeholder until layer 5**: the middleware sets the user from the
`DEV_USER_ID` / `DEV_USER_NAME` / `DEV_USER_EMAIL` / `DEV_USER_ROLES` config values, so every request acts as the same person.

- **Public API** (`index.ts`): `createIdentityMiddleware({ devUserId, devUserName, devUserEmail, devUserRoles })`, `getCurrentUser(c)`,
  type `CurrentUser` (`{ id, name, email, roles }`; the email is how the MCP tool servers know the person (sent as `X-User-Email`); the name goes into the system prompt, the roles decide
  which documents retrieval may search. The dev user has every role by default).
- **Stable promise**: layer 5 swaps the internals for JWT verification. Callers only use
  `getCurrentUser(c)`, so they do not change.
- **Depends on**: `core` only.
- **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/identity`
