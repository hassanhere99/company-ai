# Keycloak realm `acme`

`realm-acme.json` is imported by `docker compose -f infra/docker-compose.yml up -d keycloak`
(`--import-realm`; it only imports a realm that does not exist yet, so after editing the file run
`docker compose -f infra/docker-compose.yml down -v` to start clean). Admin console:
http://localhost:8080 (admin / admin). **Development only**: plain HTTP, throw-away passwords, a
client secret in a file.

| What                              | Value                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------- |
| Realm roles                       | `intern`, `employee`, `hr`, `admin`                                                         |
| Users                             | alice (intern), bob (employee), carol (hr), dave (admin); password `<name>-dev-password`    |
| Emails                            | `<first>.<last>@acme.test`, the same people as the HR demo data (`apps/mcp-hr/src/seed.ts`) |
| `company-ai-web`                  | public client, Authorization Code + PKCE (S256), redirect `http://localhost:3000/*`         |
| `company-ai-api`                  | confidential client (secret `dev-only-company-ai-api-secret`), standard token exchange on   |
| `mcp-hr`, `mcp-jira`, `mcp-slack` | resource servers (bearer-only), each with a client role `caller`                            |

How a token gets the right `aud` (the part that is easy to get wrong):

- Web tokens: client scope `acme-api-audience` has an Audience mapper, so `aud=company-ai-api`. The web
  client has no MCP scope, so **no MCP server would accept its token** (that is the point).
- Exchanged tokens: `company-ai-api` has the client scopes `mcp-hr`, `mcp-jira`, `mcp-slack`, each mapping
  the `caller` role of one MCP client, and an "audience resolve" mapper that turns those roles into `aud`.
  Every Acme role is a composite that includes the three `caller` roles. The exchange request names one
  `audience`, and Keycloak keeps only that one in the token.
- Both: client scope `acme-identity` adds `sub`, `email`, `name`, `preferred_username` and a flat `roles`
  claim (realm roles). The API and the servers keep only the four roles Acme knows.

Check a running realm by hand (`docs/LAYER-5.md`, "Verify the realm") with `curl`.
