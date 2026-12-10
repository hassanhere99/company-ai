# identity

Who is making this request. Authentication only (who are you); what you may do is `auth` (layer 5).

- **Public API** (`index.ts`): `getCurrentUser(c)` -> `CurrentUser { id, name, email, roles, token }`;
  `createOidcIdentity({ verifier })` and `createDevIdentity({ devUserId, devUserName, devUserEmail,
devUserRoles })` (Hono middleware); `normaliseDisplayName(raw)`.
- **OIDC mode** (`AUTH_MODE=oidc`, the default): `Authorization: Bearer <access token>`, verified by
  `@company-ai/oidc` (`jose`, cached JWKS, RS256/ES256 only, issuer, `aud=company-ai-api`, expiry and
  not-before with 30 s skew). No token or a bad one: **401** with `WWW-Authenticate: Bearer` (and
  `error="invalid_token"` when a token was sent). The identity provider's keys unreachable: **503**.
  The reason a token was rejected goes to the log, never to the client.
- **Dev mode** (`AUTH_MODE=dev`): every request is the `DEV_USER_*` person. `loadConfig` and `createApp`
  both refuse it when `NODE_ENV=production`.
- **Claims are normalised here, once** (this is the trust boundary the prompt renderer relies on): the name
  is one line, control characters and braces removed, whitespace collapsed, at most 100 characters with
  an ellipsis (`identity.claims.ts`); roles are intersected with the known list (`intern`, `employee`,
  `hr`, `admin`), unknown ones dropped; email lower-cased and validated; `sub` printable ASCII only.
- `token` is the raw access token of this request (empty in dev mode). It exists for one purpose, the
  token exchange with the MCP servers. Never log it or store it.
- **Depends on**: `core`, `@company-ai/oidc`. **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/identity` (a test OIDC issuer on a random port, no Keycloak).
