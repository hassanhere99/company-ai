# chat

`POST /chat`: takes a question, streams the answer as server-sent events. `POST /chat/confirm`:
approves or rejects a write action the model proposed.

- **Public API** (`index.ts`): `createChatService({ llm, conversations, smallModel, bigModel, routerConfig, cache?, usage?, limits?, tools?, auth, audit, guardrails, maxToolIterations, prompts, rag, persona, contextBudgetTokens, now? })`,
  `createChatRoutes(service)`.
- **Request**: `{ conversationId?: uuid, message: 1-4000 chars }` (`ChatRequestSchema` in
  `@company-ai/contracts`). Body limit 64 KB. Bad input is a 400, a foreign or unknown
  conversation is a 404, both before any streaming starts.
- **Response**: `text/event-stream`, header `X-Conversation-Id`. Events `citation`* (one per
  passage sent to the model: `n`, `documentId`, `chunkId`, `title`, `headingPath`, `score`), then
  `token`*, and between model calls `tool_call` and `tool_result` (a short summary, never the raw
  data); then the stream ends with exactly one of `done` (`conversationId`, `messageId`, `usage`, `cached`),
  `error` (`code`, safe `message`) or `confirmation_required` (`actionId`, `tool`, `argsSummary`,
  `expiresAt`: a write action is waiting for a human).
- **Tool loop** (`chat.loop.ts`): with tools up, the model gets them and `MODEL_BIG` answers (small
  models call tools badly; the layer 7 router keeps that rule: small means no tools shown). Up to `TOOL_MAX_ITERATIONS` (5) model
  calls; then `error tool_loop_limit`. Per call: arguments are checked with the shared zod schema
  first; unknown tool, invalid arguments, tool errors and timeouts all go back to the model as the
  tool's result so it can correct itself. A **read** tool runs at once. A **write** tool never runs
  on the model's say-so: the state (transcript, the round, the iteration count) is stored in Redis
  with the pending action (5 minutes) and the stream ends with `confirmation_required`.
  The assistant's tool calls and the tool results are stored as messages once a round is complete.
- **Roles and audit (layer 5)**: the model is offered only the tools `auth.canUse(roles, tool)` allows
  (roles from the request's own token). A call to any other tool is refused **before** anything else,
  including before a human is asked to approve it, and goes back to the model as `forbidden`. Every
  decision is written to `audit` (`allowed`, `denied` by `api` or `server`, `error`); proposing a
  write is not a decision yet, approving, declining or refusing it is. On `/chat/confirm` the roles are
  those of the confirming request, so a role lost in between is honoured.
- **Guardrails, input side (layer 6)**: before retrieval and before any model call the message goes
  through `guardrails.checkInput`. `block`: no model call; the refusal (in the user's language) streams
  as ordinary `token` events and a `done`, it is stored as the assistant's answer, and the decision is
  audited as `guardrail.input` / `denied` / `injection_blocked` (rule ids and score, never the text).
  `flag`: it proceeds, is audited as `allowed` / `injection_flagged`, and the system prompt gets a
  reminder for this turn. Every system prompt gets `turn.systemAppendix()` (marker rules, canary); the stored `prompt_version`
  is `v3+g1` and `prompt_hash` is sha256(prompt template hash + guardrails text hash).
  Untrusted text is wrapped in per-request random markers: each retrieved chunk (`rag` marks, `chat`
  supplies the wrapper) and every MCP tool output. A tool output the heuristics block is replaced by
  a neutral notice before the model sees it, the client's `tool_result` says it was withheld, and it is
  audited as `guardrail.tool_output` / `denied`. Our own tool messages (refusals, unknown tool) are not
  wrapped. The markers' boundary and the canary are stored with a pending action, so `/chat/confirm`
  continues with the same ones.
- **Guardrails, output side (layer 6)**: each model call's stream goes through `turn.outputGuard()`.
  Stage 1, the canary: the per-process secret in the system prompt; if it appears (even split across
  tokens) the model is no longer read, the safe text before it is sent, a refusal replaces the rest,
  the answer is stored and `done` is sent (not `error`), audited as `guardrail.output` /
  `system_prompt_leak`. Stage 2, redaction: emails, PK phones, CNICs, IBANs, Luhn-valid cards are
  replaced by `[... redacted]` while streaming (a ~40 character tail is held back and released at the
  end, or when the model fails). Client, database and the next model round only see redacted text;
  a redaction is audited as `pii_redacted` with counts. The caller's own email and any email they
  typed are kept. Salaries are not touched (authorization's job).
- **`POST /chat/confirm`** `{ actionId, approve }`: same user only. 404 for an unknown, expired or
  someone else's action, 409 if it was already answered (all before streaming). Approve runs the
  tool with `idempotencyKey = actionId` and the exact arguments the human saw, then resumes the loop
  and streams the answer. Reject tells the model the user declined. The action is consumed
  atomically (Lua script in `tools`), so a double click or two tabs run it once.
- **Order**: store the user message, render the system prompt, retrieve passages for the user's
  roles, fit passages + history to the budget, send citations, call the model, store the answer with
  the prompt `version` + `hash` and the ids of the chunks the model saw (`contextChunkIds`).
- **Context block**: the question is sent as `<context>[1] ... [2] ...</context>\n\nQuestion: ...`
  (see `rag.formatContextBlock`): fenced, numbered, labelled as data. The stored message is the raw
  question; the block exists only in the request. Nothing matched = an explicit "no documents matched".
- **Context budget** (`chat.context.ts`): `buildPrompt` keeps the system prompt, the current message
  with its context block, and the newest history that fit `CONTEXT_BUDGET_TOKENS` (default 6000).
  Tokens are an _estimate_ (chars / 4, `core/tokens.ts`). Over budget: the lowest-scoring passages
  go first (the best one is kept), then whole history messages, oldest first. The database keeps
  everything. If it still does not fit, it is sent anyway (and logged).
- **Client leaves**: the provider is aborted and the partial answer is stored with
  `interrupted = true`. A model failure mid-answer does the same and sends `error`.
- **Errors**: the client only sees fixed messages (`llm_unavailable`, `llm_timeout`, `llm_error`,
  `internal_error`); the real error is logged with the request id.
- **Retrieval failures** end the stream with an `error` event (`knowledge_base_unavailable` when the
  embedding model changed and documents need re-ingesting, else `llm_*`). The model is never asked
  to answer without its context.
- **Layer 7 pipeline** (`chat.service.ts`, `chat.loop.ts`, `chat.replay.ts`): auth, rate limit
  (429 + `Retry-After`), conversation lock (409 `conversation_busy`), input guardrails, cache lookup,
  retrieval, `route()`, model/tool loop, output guard, cache store. A hit is replayed as `token`
  events plus citations through the output guard, stored as a message with `cached = true`, and ends
  with `done` `cached: true`. The small model's first 300 characters are held back while strong
  context exists, so a refusal or empty answer can be retried once on the big model before the client
  saw anything. Every model call and every hit writes a `llm_calls` row. `/chat/confirm` takes the same
  lock. A follow-up turn, a tool turn, flagged input or an interrupted answer is never cached.
- **Layer 8 spans** (`chat.service.ts`, `chat.loop.ts`): `start()`/`confirm()` receive the request's root
  span and hang one child per step under it: `identity`, `limits`, `guardrails.input`, `cache.lookup`,
  `rag.retrieve`, `router`, one `chat <model>` per model call (an escalation is a second one),
  `execute_tool <name>` per tool call (its `traceparent` goes to the MCP server), `guardrails.output`,
  `cache.store`. The model and tool spans use the OpenTelemetry GenAI attribute names. A span holds
  facts (cache result, route and reason, top score and chunk ids, rule ids, decisions), never the
  question, the answer, a name or an email; `OTEL_CAPTURE_CONTENT` adds redacted text locally only.
  The trace id is stored on the messages, `llm_calls` rows and audit rows the turn writes, together
  with the model and router tier on assistant messages. Test: `chat.spans.test.ts`, `chat.trace-ids.test.ts`.
- **Depends on**: `llm`, `conversations`, `prompts`, `rag`, `tools`, `auth`, `audit`, `guardrails`, `cache`, `router`, `usage`, `limits`, `identity`, `core`. **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/chat` (real Postgres, `FakeProvider`;
  `chat.rag.test.ts` ingests `infra/docs` and checks grounding, citations and ACLs;
  `chat.tools.test.ts` runs the loop against real MCP servers on random ports: read tool, confirm,
  reject, expiry, other user, double-click race, invalid arguments, timeout, loop cap;
  `chat.guardrails.test.ts`: blocked and flagged messages, the classifier failing open, a poisoned
  document and a poisoned tool output).
  `chat.cache.test.ts`, `chat.router.test.ts`, `chat.limits.test.ts` and `chat.problem.test.ts` cover layer 7
  (`chat.pipeline.testkit.ts` builds the whole pipeline with a scripted model).
