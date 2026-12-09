# identity

Who is making this request. **Placeholder until layer 5**: the middleware sets the user from the
`DEV_USER_ID` config value, so every request acts as the same person.

- **Public API** (`index.ts`): `createIdentityMiddleware({ devUserId })`, `getCurrentUser(c)`,
  type `CurrentUser`.
- **Stable promise**: layer 5 swaps the internals for JWT verification. Callers only use
  `getCurrentUser(c)`, so they do not change.
- **Depends on**: `core` only.
- **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/identity`
