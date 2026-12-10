# llm

One interface for "something that answers", with a real and a fake implementation.

- **Public API** (`index.ts`): `LLMProvider` (`chat` streams `text` / `tool_call` / `done` chunks,
  `embed`), `createLlmProvider(config)` (picks by `LLM_PROVIDER`), `createOllamaProvider`,
  `createFakeProvider`, the `LLMError` family, and the `Msg` (tool results carry `toolCallId` and `toolName`), `ToolDef`, `ToolCall`, `Usage` types.
- **OllamaProvider**: streams `/api/chat` NDJSON (lines can be split across network chunks),
  maps `prompt_eval_count` / `eval_count` to usage, one timeout (`LLM_TIMEOUT_MS`) per request,
  `AbortSignal` support.
- **Structured output**: `ChatRequest.format` (a JSON Schema) is sent as Ollama's `format`, so a
  classifier gets parseable JSON; `temperature` and `maxOutputTokens` (never above the configured cap)
  are sent in `options` too. All three are optional; unset, nothing changes.
- **Embeddings**: `embed(texts, model)`. Ollama gets `POST /api/embed` with explicit
  `options.num_ctx` (`OLLAMA_EMBED_NUM_CTX`) and `truncate: false`: never Ollama's defaults. The fake
  returns a deterministic hashed bag-of-words vector (768 dims, unit length; lower-cased, plural "s"
  and common words ignored, task prefixes ignored), so texts that share words score higher and
  retrieval tests are real, though not semantic.
- **Errors** (messages are for operators: log them, never show them to users):
  `OllamaUnreachableError`, `ModelNotPulledError`, `LLMTimeoutError`, `LLMAbortedError`,
  `LLMProviderError`. Each has a `code`.
- **FakeProvider**: first matching rule on the last user message wins, else
  `Fake reply to: <message>`. Streams word by word. `rules[].tokenDelayMs` holds a stream open,
  `failWith` / `failAfterTokens` script failures, `reply` may be a function of the request (to
  script a model that reads its system prompt), `.calls` records what the model was given.
  **Scripted tool calls**: `rules[].toolCalls` makes the fake call tools. An array calls them until a tool
  result is the last message, then answers with `reply`. A function of the request decides on every call
  (empty = answer now), to script retries after an error or a model that never stops.
- **Wire tool names** (`llm.wire.ts`, the one place that knows the rule): models and most providers
  only accept function names matching `^[a-zA-Z0-9_-]{1,64}$`, so `hr.apply_leave` goes out as
  `hr__apply_leave`. Both providers are wrapped by `withWireToolNames`: requests (tools, earlier
  tool calls, tool results) are translated on the way in and `tool_call` chunks on the way out, so
  the provider and the model only ever see wire names, and callers only registry names.
  `wireNameProblem(name)` says why a registry name cannot be used (invalid, or not reversible).
  `FakeProvider.calls` therefore shows wire names, and a rule's `toolCalls` use them too.
- **Config**: `LLM_PROVIDER` (`ollama`|`fake`), `OLLAMA_URL`, `MODEL_SMALL`, `MODEL_BIG`,
  `LLM_TIMEOUT_MS`, `OLLAMA_EMBED_NUM_CTX`, `OLLAMA_NUM_CTX` and `LLM_MAX_OUTPUT_TOKENS` (sent as `options.num_ctx` /
  `num_predict` on every chat; without them Ollama silently truncates the front of long prompts).
- **Depends on**: `@company-ai/contracts` (the `Usage` type). **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/llm` (Ollama against a mocked `fetch`).
- `FakeRule.model`: the rule matches only requests for that model id (script the small and the big
  model differently, or swap in a worse one).
