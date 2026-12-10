# router

Chooses the model for a turn, and recognises a failed answer. Pure functions: no I/O, no tables.

- **Public API** (`index.ts`):
  - `route(signals, config) -> { model: 'small' | 'big', reason }`. Signals: the message, how many
    messages the conversation already has, the retrieval result (`topScore`, `relevantChunks`) and the tools
    shown to this user's roles (`{ read, write }`). Config: `strongScore`, `longMessageChars`,
    `longConversationMessages`, `maxChunksForSmall` (from the `ROUTER_*` env vars, wired in `app.ts`).
  - `routeResumedToolTurn()`: the decision for a write action a human approved (big).
  - `hasStrongContext(retrieval, config)`, `looksLikeNoAnswer(text)`, `isSmalltalk(text)`.
- **Rules, first match wins**: small talk (English, Roman Urdu, Urdu) is small and gets no tools; an action
  verb with write tools shown, or a first-person message ("my", "meri", "میری") with any tool shown, is big
  (**whenever tools are shown to the model, it is the big one**: this is the rule layer 4 left implicit);
  a long conversation or long message is big; no matching document is small if no tool exists, big if one does
  (what the documents lack, a tool may hold); asking for pay or balances ("CEO ki salary kitni hai") counts as a tool need; one to three chunks with a
  strong best score is small; anything else (weak or many chunks) is big.
- **Reasons** (`smalltalk`, `write_tool_likely`, `read_tool_likely`, `long_conversation`, `long_message`,
  `no_context`, `no_context_tools_available`, `strong_context`, `many_chunks`, `weak_context`, `tool_turn_resumed`) are stored in
  `llm_calls.reason`.
- **`looksLikeNoAnswer`**: "I don't know", "I can't help", "mujhe nahi pata", "معلوم نہیں" in the opening
  300 characters of an answer. Chat uses it to decide whether to escalate a small answer.
- **Depends on**: nothing. **Owns tables**: none.
- **Test**: `pnpm test apps/api/src/modules/router` (a 40-row decision table plus word-list tables).
