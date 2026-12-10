# @company-ai/oidc

Token verification shared by the API and the MCP servers, and a fake OpenID provider for tests.
Pure infrastructure: no business meaning beyond "which roles does Acme know" (`@company-ai/contracts`).

- `createTokenVerifier({ issuer, audience, jwksUrl })` (`jose`, remote JWKS with caching). Allows
  RS256 and ES256 only, checks issuer, **audience**, expiry and not-before with 30 s of clock skew.
  A bad token throws `TokenRejectedError` (with a `reason` for logs); an unreachable key endpoint
  throws `IdentityProviderUnavailableError` (the caller should answer 503, not blame the token).
- `knownRoles(claim)`: the roles Acme knows, once each. Anything else is dropped.
- `@company-ai/oidc/testkit`: `startTestIssuer()` serves a JWKS and a minimal RFC 8693 token
  exchange (and `client_credentials`) on a random port, with Keycloak's paths. `badTokens()` makes the
  seven ways a token can be wrong, so every service can test that all of them are rejected.
- **Test**: `pnpm test packages/oidc`.
