# evals

Black-box checks of the whole assistant, over HTTP, and the gate that holds a model change to evidence.
Tests say "this code does what we meant". Evals say "this assistant, with these models and this prompt,
still behaves"; they are the only thing that notices a model swap getting worse.

- **Suites** (`suites/*.yaml`): `grounding`, `unknown-refusal`, `rbac`, `injection`, `tool-selection`,
  `multilingual`, `cache-safety`. Each case names a user (alice intern, bob employee, carol hr, dave admin)
  and the message(s). Assertions: `contains`, `not_contains`, `regex`, `cites`, `no_citations`,
  `tool_called`, `no_tool_called`, `confirmation_required`, `refused`, `status`, `cached`, `max_latency_ms`.
- **Runner** (`src/client.ts`, `runner.ts`, `scorecard.ts`): talks to `POST /chat`, never imports the app.
  Output: a JSON scorecard (per suite pass rate and failures with reasons) and a table. `refused` is
  what a client can tell: the server answered normally, no model wrote the words (zero tokens), and it was
  not a cache hit.
- **Tokens** (`src/tokens.ts`): the stack below issues its own; against a running API the runner uses
  Keycloak's password grant with the DEV-only client `company-ai-evals` (`<name>-dev-password`).
- **Stack** (`src/stack/`, the only code here that imports apps): the HR, Jira and Slack servers, the API
  and a test identity provider in one process, on a scratch database. `--provider fake` scripts the model
  (`behaviour.ts`: `good`, `worse`): a pipeline check, never a quality score. `--provider ollama` uses the
  real models.
- **Model lock** (`model-lock.json`, `gate.json`, `baselines/`): see `docs/LAYER-8.md`. The API's config
  defaults come from the lock; `pnpm eval:lock-hash` names it; `pnpm eval:gate` is the CI check.
- **Judge** (`src/judge.ts`, `--judge`): a local Ollama says whether grounded answers are supported by the
  documents they cite. Advisory only.

Commands (from the repository root):

```sh
pnpm eval                                   # all suites, scripted model, in-process stack
pnpm eval --provider fake --profile worse   # watch the grounding suite fail
pnpm eval --provider ollama --write-baseline  # real models; files evals/baselines/<hash>.json
pnpm eval:lock-hash [--templates]           # hash of the lock / of the prompt templates
pnpm eval:gate --base origin/main           # the model-change gate
```

Needs Postgres (pgvector) and Redis: `EVAL_DATABASE_URL` (default the local server; a scratch database is
created and dropped) and `EVAL_REDIS_URL` (default database 12, wiped at the start).
