# identity

Who is making this request. **Placeholder until layer 5**: the middleware sets the user from the
`DEV_USER_ID` / `DEV_USER_NAME` config values, so every request acts as the same person.

- **Public API** (`index.ts`): `createIdentityMiddleware({ devUserId, devUserName })`, `getCurrentUser(c)`,
  type `CurrentUser` (`{ id, name }`; the name goes into the system prompt).
- **Stable promise**: layer 5 swaps the internals for JWT verification. Callers only use
  `getCurrentUser(c)`, so they do not change.
- **Depends on**: `core` only.
- **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/identity`
