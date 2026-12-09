# conversations

Stores chats: who started them and every message in order.

- **Public API** (`index.ts`): `createConversationsService({ db })` with
  - `create(userId)`
  - `append(userId, conversationId, { role, content, interrupted? })`
  - `loadHistory(userId, conversationId)` (oldest first)
  - types `Conversation`, `StoredMessage`, `NewMessage`, `MessageRole`.
- **Ownership**: `append` and `loadHistory` take the user id. A conversation that is missing or
  belongs to someone else gives the same 404, so ids cannot be probed.
- **`interrupted`**: true on an assistant message that was cut short.
- **Depends on**: `core` (db, errors).
- **Owns tables**: `conversations(id, user_id, created_at)`,
  `messages(id, conversation_id, seq, role, content, interrupted, created_at)`.
  Order comes from `seq`, an identity column, not from timestamps.
- **Test**: `pnpm test apps/api/src/modules/conversations` (needs Postgres).
