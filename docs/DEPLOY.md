# Deploying to one machine

This is a production-shaped setup for ONE VM with Docker. It is what you need to run the assistant for a
company; it is not high availability (see the end).

## What runs

`infra/docker-compose.prod.yml`: Caddy (TLS), the API, three MCP servers, Postgres (pgvector), Redis,
Ollama, Keycloak (production mode) and Jaeger. Only Caddy (80, 443) is open to the world. Jaeger's UI is
on `127.0.0.1:16686` of the VM: reach it with `ssh -L 16686:localhost:16686 you@vm`. Every service has a
restart policy and a memory limit; Ollama also has a CPU limit.

Each app has its own `Dockerfile` (two stages, `pnpm deploy --prod`, runs as the `node` user, healthcheck
with Node itself because the image has no curl). Build from the repository root:

```sh
for app in api mcp-hr mcp-jira mcp-slack; do docker build -f apps/$app/Dockerfile -t company-ai/$app:latest .; done
```

The Keycloak and Jaeger images have no shell, so they have no healthcheck; check Keycloak by opening
`https://<AUTH_DOMAIN>/realms/acme` (it returns JSON).

## Sizing: CPU-only Ollama, honestly

The models are the cost. Rough planning figures (not measurements: check with `ollama run <model> --verbose`
on your VM before promising anything):

| VM                      | qwen2.5:1.5b          | qwen2.5:7b                                                                                         |
| ----------------------- | --------------------- | -------------------------------------------------------------------------------------------------- |
| 4 vCPU, 16 GB           | usable, a few seconds | too slow: tens of seconds per answer                                                               |
| 8 vCPU, 24 GB (advised) | seconds               | roughly 5 to 10 tokens/s: an answer of 150 tokens is 15 to 30 s, plus 5 to 20 s to read the prompt |
| 16 vCPU, 32 GB          | fast                  | roughly twice the 8 vCPU figures                                                                   |

The router sends most questions with strong context to the small model for this reason; a question that
needs tools or escalates goes to the 7B and is slow. One 7B answer uses all the cores for its duration:
`OLLAMA_NUM_PARALLEL=1` means a second user waits. The limits (20 requests a minute per user) do not
protect Ollama; for a company of 50 people, expect queueing at peak. A GPU, or a smaller `MODEL_BIG`
(measured with `pnpm eval`, see `docs/LAYER-8.md`), is the real fix. The first request after a restart
also loads the model from disk (30 s or more).

## First deploy

1. DNS: `CHAT_DOMAIN` and `AUTH_DOMAIN` point at the VM; ports 80 and 443 are open.
2. `cd infra/secrets`, copy each `*.env.example` to `*.env`, set every `change-me` (`openssl rand -base64 33`).
   Passwords in `DATABASE_URL` and `REDIS_URL` must match `postgres.env` and `redis.env`.
3. Build the images (above), then `docker compose -f infra/docker-compose.prod.yml --env-file infra/secrets/deploy.env up -d`.
4. Pull the models into the Ollama volume (once):
   `docker compose -f infra/docker-compose.prod.yml exec ollama sh -c 'ollama pull qwen2.5:1.5b && ollama pull qwen2.5:7b && ollama pull nomic-embed-text'`
5. Create the realm. **Do not import `infra/keycloak/realm-acme.json`**: it is the dev realm. It has four users with
   known passwords, the `company-ai-evals` client that allows the password grant, and a client secret that is in
   git. Build the production realm from it by hand: realm `acme`; roles `intern`, `employee`, `hr`, `admin`
   (composites as in the file); the clients `company-ai-web` (public, PKCE, your real redirect URI),
   `company-ai-api` (confidential, your own secret, token exchange on) and `mcp-hr`, `mcp-jira`, `mcp-slack`;
   the client scopes `acme-identity`, `acme-api-audience`, `mcp-*`; real users or your identity provider. Set
   the same secret in `api.env`. The page learns where to log in from the API (`GET /config.js`, built from `OIDC_ISSUER` and `OIDC_WEB_CLIENT_ID`), so no source file needs editing; set `OIDC_WEB_CLIENT_ID` in `api.env` if your public client is not called `company-ai-web`.
6. Ingest the documents (needs Ollama up and the embedding model pulled). Mount your documents folder; re-run when a document changes:
   `docker compose -f infra/docker-compose.prod.yml --env-file infra/secrets/deploy.env run --rm -v "$PWD/infra/docs:/docs:ro" api node dist/ingest.js /docs --prune`

## Migrations on deploy

The API's migrations run as a one-shot service (`migrate`, `node dist/migrate.js`) that must succeed before
the API starts (`service_completed_successfully`). Each MCP server applies its own schema's migrations when it
starts. All of them take one Postgres advisory lock, so they never run at the same time. Migrations only go
forward: to deploy a breaking change, add the new column first, deploy code that writes both, then remove
the old one in a later release. Rolling back means restoring a backup (below), so take one before a deploy
that migrates.

## Backups, and proving they restore

```sh
# Backup (the whole application database; Keycloak has its own database "keycloak": dump it too)
docker compose -f infra/docker-compose.prod.yml exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -Fc company_ai' > company_ai-$(date +%F).dump

# Restore test: into a throwaway database, then look at it. Do this once a month, not once.
docker compose -f infra/docker-compose.prod.yml exec -T postgres sh -c 'createdb -U "$POSTGRES_USER" restore_test'
docker compose -f infra/docker-compose.prod.yml exec -T postgres sh -c 'pg_restore -U "$POSTGRES_USER" -d restore_test' < company_ai-$(date +%F).dump
docker compose -f infra/docker-compose.prod.yml exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d restore_test -c "select count(*) from messages" -c "select count(*) from chunks"'
docker compose -f infra/docker-compose.prod.yml exec -T postgres sh -c 'dropdb -U "$POSTGRES_USER" restore_test'
```

A backup you have not restored is a hope. Copy the dumps off the machine. Redis (limits, cache) is not worth backing up.

## Rotating the Keycloak client secret

The API's secret is `company-ai-api`'s in Keycloak and `OIDC_CLIENT_SECRET` in `infra/secrets/api.env`.

1. Keycloak admin, realm acme, Clients, `company-ai-api`, Credentials, Regenerate. The old secret stops working at once.
2. Put the new value in `api.env`, then `docker compose ... up -d api` (a restart also empties the API's cache of exchanged tokens).
3. Until step 2 finishes, tool calls fail (chat without tools keeps working). Do it in a quiet minute.
4. Check: ask for your leave balance; the answer should come back with a tool call. Rotate on a schedule and whenever someone with access leaves.

## What to watch in Jaeger

Open the UI through the tunnel, service `company-ai-api`. Traces carry no prompt or answer text. Look for:

- Traces with errors (`error.type`), and `http.response.status_code` 429 (`limits.result`) or 5xx.
- Slow `chat <model>` spans: `llm.latency_ms` over your own bar; `llm.escalated=true` often means the small model keeps failing.
- `cache.result`: a falling hit rate; `cache.skipped_because` for why. `rag.retrieve`: `rag.chunk_count=0` or a low `rag.top_score` means the documents do not cover what people ask.
- `guardrails.input` with `guardrails.decision=block` in a burst (someone probing), and `guardrails.output` redactions or `canary_leak`.
- `execute_tool` spans with `tool.decision=denied`, and `mcp.tool` spans with `policy.decision=denied`: the same user trying again and again.
- A trace id from a user's report: `X-Trace-Id` in the response, or `GET /admin/messages/<id>/trace` (admin token) for the model, prompt, sources and a link.

Jaeger is a debugger, not a monitor: it does not alert and keeps what fits on its disk volume. There are no metrics or
alerts in this repository. At minimum, watch `docker compose ps` for restarts, disk use of the volumes, and Ollama's memory.

## What this does not cover

One VM is one failure domain. No replicas, no automatic failover, no zero-downtime deploy (the API is down for a few seconds
while it restarts), no secrets manager (env files with `chmod 600`), no log shipping, no image signing or scanning, and
Postgres runs as one superuser shared by every service. Each is a reasonable next step; none is hard.
