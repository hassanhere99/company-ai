# ADR 0004: rate limits and the conversation lock are a `limits` module, not part of `cache`

Status: accepted (layer 7). Corrects `PLAN.md` PR 7, which lists the per-user rate limit with the cache.

## Context

The plan groups "cache + router + rate limit". A rate limit shares only a Redis connection with the
cache. It has a different reason to change (abuse and cost control, not answer reuse), a different
failure policy, and `chat` needs it before the cache is even consulted (a cache hit still counts as a
request). Putting it in `cache` would make a module with two unrelated jobs, and the lock for
concurrent turns would have no home at all.

## Decision

1. `modules/limits` owns the per-user token bucket (Lua), the daily token budget and the per-conversation
   lock (SET NX with a TTL, a token-checked Lua release, a heartbeat while the stream is read). No tables:
   everything is in Redis.
2. `limits` fails OPEN: if Redis cannot be reached the request goes through and a warning is logged. A
   Redis outage must not turn into a chat outage; the model server and authorization are still there.
3. The lock key contains the user id, so nobody can lock, or even probe, another user's conversation.
4. Two small additions that follow from the same layer: `usage.cache_result` has a fourth value,
   `skipped`, for turns that never consult the cache (follow-ups, confirmations), and the router treats
   "tools shown" as "big model" (small models call tools badly), so `small` always means no tools.

## Consequences

- `chat` depends on one more module (`cache`, `router`, `usage`, `limits`); `depcheck` still passes.
- The daily budget is checked before a request and charged after it, so one request can overshoot it.
- With Redis down there is no rate limit and no lock: two concurrent turns could interleave.
