# chat

`POST /chat`: takes a question, streams the answer as server-sent events.

- **Public API** (`index.ts`): `createChatService({ llm, conversations, model })`,
  `createChatRoutes(service)`.
- **Request**: `{ conversationId?: uuid, message: 1-4000 chars }` (`ChatRequestSchema` in
  `@company-ai/contracts`). Body limit 64 KB. Bad input is a 400, a foreign or unknown
  conversation is a 404, both before any streaming starts.
- **Response**: `text/event-stream`, header `X-Conversation-Id`. Events `token`* then one `done`
  (`conversationId`, `messageId`, `usage`) or one `error` (`code`, safe `message`).
  `tool_call`, `tool_result`, `citation` are in the contract but not emitted yet.
- **Order**: store the user message, call the model, store the answer.
- **Client leaves**: the provider is aborted and the partial answer is stored with
  `interrupted = true`. A model failure mid-answer does the same and sends `error`.
- **Errors**: the client only sees fixed messages (`llm_unavailable`, `llm_timeout`, `llm_error`,
  `internal_error`); the real error is logged with the request id.
- **Depends on**: `llm`, `conversations`, `identity`, `core`. **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/chat` (real Postgres, `FakeProvider`).
