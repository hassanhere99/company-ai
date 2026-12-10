# ADR 0002: OAuth token exchange (RFC 8693) instead of forwarding the user's token

Status: accepted (layer 5). Corrects `PLAN.md` PR 5, which says "the user's token is forwarded on
every MCP call".

## Context

The user logs in to Keycloak and the browser holds an access token whose audience is the API
(`aud=company-ai-api`). The MCP servers must know who is calling. Forwarding that same token to
every MCP server is the obvious design, and the MCP authorization spec forbids it ("token
passthrough"): an MCP server must only accept tokens issued **for itself** (its `aud`).

Passthrough is also unsafe in practice. A token that every server accepts is a master key: a bug or
a compromise in `mcp-slack` leaks a token that works against `mcp-hr` and against the API. The
servers cannot tell "this was meant for me" from "this was meant for someone else and leaked".

## Decision

1. The API verifies the user's token (`aud=company-ai-api`) and then performs **OAuth 2.0 Token
   Exchange (RFC 8693)** against Keycloak, once per MCP server it needs: it swaps the user's token for a
   short-lived token with `aud=mcp-hr` (or `mcp-jira`, `mcp-slack`), the same subject, email and roles.
2. Each MCP server verifies that token (issuer, **its own audience**, RS256/ES256 only) and takes the
   caller's identity from it, and from nowhere else. It rejects the API-audience token and any other
   server's token. `MCP_SERVICE_TOKEN` and `X-User-Email` are removed.
3. Exchanged tokens are cached in memory per (user token, audience) until 10 s before they expire,
   with concurrent exchanges for the same key sharing one request.
4. Discovery (`tools/list` at startup) has no user. The API uses its own identity for it: a
   `client_credentials` token for the `company-ai-api` client, exchanged for each server's audience. That
   token has no email and no roles, so a server lets it list tools and nothing else.
5. Keycloak: **standard** token exchange (V2, on by default from Keycloak 26.2; enabled per client with
   the `standard.token.exchange.enabled` attribute). The confidential client `company-ai-api` is the
   requester. The subject token's `aud` must contain the requester, which the web client's audience
   mapper guarantees. In standard exchange the `audience` parameter only **filters** the audiences the
   requester's client scopes already produce, it never adds one. So `company-ai-api` has three client scopes
   (`mcp-hr`, `mcp-jira`, `mcp-slack`), each mapping the client role `caller` of one MCP client, and an
   "audience resolve" mapper turns those roles into `aud`. A user can only get an `mcp-hr` token if they
   hold `mcp-hr/caller`; all four Acme roles are composites that include it. The web client has none of
   these scopes, so its token is never accepted by an MCP server.

## Consequences

- One extra HTTP round trip per (user token, server), then cached. A token revoked at Keycloak stays
  usable at an MCP server until its (short, <= 5 min) expiry.
- The API holds a client secret (`OIDC_CLIENT_SECRET`). It can mint tokens for the three servers
  only for a user whose own token it holds, or the secretless discovery identity.
- The MCP servers are independent of the API: they need only the issuer URL and their own audience name.
- The realm file cannot be run in this repository's CI (no Keycloak); the tests use a test issuer
  that implements the same protocol rules (`@company-ai/oidc/testkit`). LAYER-5 lists the `curl`
  commands that verify the real realm.

## New package

`packages/oidc` holds what the API and the MCP servers share (verification, known roles, the test issuer).
Copying `jose` configuration into four places would break rule 4, and algorithm allow-lists are the kind of
code that must not drift apart.

## Refusals are marked

A server refusal is an MCP error result whose `_meta` has `acme/error: forbidden` (constants in
`@company-ai/contracts`). The API reads it to audit the call as "denied by the server" and not as a
generic tool error. The message never says whether the target exists.

## A tool for "my salary"

`hr.get_salary` takes any employee's email and, since layer 5, only HR and admins may use it. Letting
an intern ask for their own pay needs a different tool, so the model is never offered a powerful tool
that the policy then has to refuse most of the time. `hr.get_my_salary` has no arguments: the server
knows the caller from the token, so there is nothing to mistype and nothing to forge. Both tools
still enforce the rule in the HR server ("HR/admin, or your own salary"); the API's `rbac.yaml` only
decides which one the model is shown.
