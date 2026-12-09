# chat

`POST /chat`: takes a question, streams the answer as server-sent events.

- **Public API** (`index.ts`): `createChatService({ llm, conversations, model, prompts, rag, persona, contextBudgetTokens, now? })`,
  `createChatRoutes(service)`.
- **Request**: `{ conversationId?: uuid, message: 1-4000 chars }` (`ChatRequestSchema` in
  `@company-ai/contracts`). Body limit 64 KB. Bad input is a 400, a foreign or unknown
  conversation is a 404, both before any streaming starts.
- **Response**: `text/event-stream`, header `X-Conversation-Id`. Events `citation`* (one per
  passage sent to the model: `n`, `documentId`, `chunkId`, `title`, `headingPath`, `score`), then
  `token`*, then one `done` (`conversationId`, `messageId`, `usage`) or one `error` (`code`, safe
  `message`). `tool_call`, `tool_result` are in the contract but not emitted yet.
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
- **Depends on**: `llm`, `conversations`, `prompts`, `rag`, `identity`, `core`. **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/chat` (real Postgres, `FakeProvider`;
  `chat.rag.test.ts` ingests `infra/docs` and checks grounding, citations and ACLs).
