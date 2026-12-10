# limits

Who may start work, and how often: a per-user request rate, a daily token budget, and one turn at a time
per conversation. All state is in Redis, shared by every API instance. No tables.

- **Public API** (`index.ts`): `createLimitsService({ redis, config, logger, now? })` with
  - `checkRequest(userId)`: take one request from the user's token bucket, then check today's token
    budget. Throws a **429** `rate_limited` or `daily_token_budget_exceeded` with a `Retry-After` header
    (seconds, rounded up). Checked before any model work.
  - `recordTokens(userId, tokens)`: add a model call's tokens (prompt + completion) to today's budget.
  - `lockConversation(userId, conversationId) -> { keepAlive(), release() }`: throws a **409**
    `conversation_busy` if another turn of this user's conversation holds the lock.
- **Token bucket** (`limits.bucket.ts`): a Lua script, so take-or-refuse is one atomic step across
  instances and uses Redis's clock. Capacity = `RATE_LIMIT_PER_MINUTE`, refilling continuously at
  that rate per minute: a short burst is fine, a sustained flood is not. Per user.
- **Daily budget**: `limits:tokens:<user>:<UTC date>` (`INCRBY`, expires after 2 days). The check is
  before the call, so one request can overshoot the budget by its own cost; it cannot be exceeded twice.
- **Lock** (`limits.lock.ts`): `SET key token NX PX ttl`, released by a Lua script that deletes the key
  only if it still holds our token, so a holder whose lock expired cannot free the next holder's. The key
  includes the user id: nobody can lock a conversation that is not theirs. `keepAlive()` extends the
  lock every third of the TTL while a turn is streaming; if the process dies the lock expires by itself.
- **Config**: `RATE_LIMIT_PER_MINUTE`, `RATE_LIMIT_DAILY_TOKENS`, `CONVERSATION_LOCK_TTL_SECONDS`.
- **Depends on**: `core` (errors, redis, logger). **Owns tables**: none (Redis keys `limits:*`).
- **Test**: `pnpm test apps/api/src/modules/limits` (real Redis; includes a 50-way race).
