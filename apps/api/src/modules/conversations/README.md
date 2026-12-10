# conversations

Stores chats: who started them and every message in order.

- **Public API** (`index.ts`): `createConversationsService({ db })` with
  - `create(userId)`
  - `append(userId, conversationId, { role, content, interrupted?, cached?, prompt?: { version, hash }, contextChunkIds?, toolCalls?, toolCallId?, toolName? })`
  - `loadHistory(userId, conversationId)` (oldest first)
  - types `Conversation`, `StoredMessage`, `NewMessage`, `MessageRole` (`user`, `assistant`, `tool`), `StoredToolCall`.
- **Ownership**: `append` and `loadHistory` take the user id. A conversation that is missing or
  belongs to someone else gives the same 404, so ids cannot be probed.
- **`interrupted`**: true on an assistant message that was cut short.
- **`cached`** (layer 7): true on an assistant message replayed from the answer cache (no model made it).
- **`prompt`**: set on assistant messages; stored as `prompt_version` / `prompt_hash` and returned as
  `promptVersion` / `promptHash` (null on user messages), so any answer traces to its exact prompt.
- **`contextChunkIds`**: on assistant messages, the ids of the retrieved chunks that were in the
  model's context, in citation order (`[1]` is the first). Stored as `uuid[]` with no foreign key,
  because re-ingesting a document replaces its chunks and old answers keep their record.
- **Tool messages** (layer 4): an assistant message that asked for tools carries `toolCalls`
  (`[{ id, name, arguments }]`, jsonb); each result is a `tool` message with `toolCallId` and
  `toolName`. They are stored in the order they happened, so a history can be replayed to the model.
- **Depends on**: `core` (db, errors).
- **Owns tables**: `conversations(id, user_id, created_at)`,
  `messages(id, conversation_id, seq, role, content, interrupted, cached, prompt_version, prompt_hash, context_chunk_ids, tool_calls, tool_call_id, tool_name, created_at)`.
  Order comes from `seq`, an identity column, not from timestamps.
- **Test**: `pnpm test apps/api/src/modules/conversations` (needs Postgres).
