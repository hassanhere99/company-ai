import type { Redis } from '../../core/redis.js';

/**
 * A token bucket in one atomic Redis step. The bucket holds up to `capacity` requests and refills at
 * `perMinute / 60` per second, so a user may burst up to the capacity and then settles at the rate.
 * The clock is Redis's own (TIME), so every API instance agrees on it.
 *   KEYS[1] the bucket (a hash: tokens, ts), ARGV[1] capacity, ARGV[2] refill per millisecond.
 * Returns `{ allowed (1 or 0), retryAfterMs }`.
 */
const TAKE_SCRIPT = `
local capacity = tonumber(ARGV[1])
local perMs = tonumber(ARGV[2])
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local data = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil then
  tokens = capacity
  ts = now
end
tokens = math.min(capacity, tokens + (now - ts) * perMs)
local allowed = 0
local retry = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
else
  retry = math.ceil((1 - tokens) / perMs)
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now))
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / perMs) + 1000)
return { allowed, retry }
`;

export interface BucketResult {
  allowed: boolean;
  retryAfterMs: number;
}

export function createTokenBucket(redis: Redis, perMinute: number) {
  const capacity = perMinute;
  const perMs = perMinute / 60_000;
  return {
    /** Take one request from the bucket of `key`. */
    async take(key: string): Promise<BucketResult> {
      const [allowed, retryAfterMs] = (await redis.eval(
        TAKE_SCRIPT,
        1,
        key,
        String(capacity),
        String(perMs),
      )) as [number, number];
      return { allowed: allowed === 1, retryAfterMs };
    },
  };
}
