# messages

The MCP tool `post_message`. There is no real Slack: a post is a row in `slack.messages`.

- **Public API** (`index.ts`): `createMessagesService({ db })` with `post(email, input)`;
  `registerMessageTools(mcp, { service, caller, logger })`.
- **Idempotent**: `unique(author_email, idempotency_key)`; the same key returns the first message
  (`replayed: true`), the same key with other content is refused. Channels are stored as `#lower-case`.
- **Owns tables**: `slack.messages`. Only `messages.repo.ts` queries it.
- **Depends on**: `@company-ai/contracts` (tool schema), `@company-ai/mcp-kit`.
- **Test**: `pnpm test apps/mcp-slack`.
