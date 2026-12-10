import { AppError } from '../../core/errors.js';
import type { Logger } from '../../core/logger.js';
import type { Redis } from '../../core/redis.js';
import { createTokenBucket } from './limits.bucket.js';
import { createLockManager, type Lock } from './limits.lock.js';

export interface LimitsConfig {
  /** Requests per minute per user: the bucket's size and its refill rate. */
  requestsPerMinute: number;
  /** Model tokens (prompt + completion) per user per UTC day. */
  dailyTokens: number;
  /** How long a conversation lock lives without a heartbeat. */
  lockTtlMs: number;
}

/** What the limits do when Redis cannot be reached: let the request through, and say so in the log. */
const NO_LOCK: Lock = { keepAlive: () => undefined, release: () => Promise.resolve() };

export interface LimitsService {
  /**
   * Before any model work: take one request from the user's bucket, and check the day's token budget.
   * Throws a 429 `rate_limited` or `daily_token_budget_exceeded` with `Retry-After`.
   * If Redis cannot be reached it lets the request through (logged): the limits protect cost, and an
   * outage of the counter must not take the assistant down with it.
   */
  checkRequest(userId: string): Promise<void>;
  /** Add what a model call used to the user's budget for today. Never throws (a Redis failure is logged). */
  recordTokens(userId: string, tokens: number): Promise<void>;
  /**
   * One turn at a time per conversation. Throws a 409 `conversation_busy` if another turn of this
   * user's conversation holds the lock. The key includes the user, so nobody can lock a conversation
   * that is not theirs. If Redis cannot be reached there is no lock (logged).
   */
  lockConversation(userId: string, conversationId: string): Promise<Lock>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const BUDGET_KEY_TTL_SECONDS = 2 * 24 * 60 * 60;

export function createLimitsService({
  redis,
  config,
  logger,
  now = () => new Date(),
}: {
  redis: Redis;
  config: LimitsConfig;
  logger: Pick<Logger, 'warn'>;
  now?: () => Date;
}): LimitsService {
  const bucket = createTokenBucket(redis, config.requestsPerMinute);
  const locks = createLockManager({
    redis,
    ttlMs: config.lockTtlMs,
    onHeartbeatError: (err) => logger.warn({ err }, 'could not extend a conversation lock'),
  });
  const day = () => now().toISOString().slice(0, 10);
  const budgetKey = (userId: string) => `limits:tokens:${userId}:${day()}`;

  return {
    async checkRequest(userId) {
      let taken: Awaited<ReturnType<typeof bucket.take>>;
      let used: number;
      try {
        taken = await bucket.take(`limits:rate:${userId}`);
        used = taken.allowed ? Number(await redis.get(budgetKey(userId))) || 0 : 0;
      } catch (err) {
        logger.warn({ err }, 'rate limit unavailable (Redis): letting the request through');
        return;
      }
      if (!taken.allowed) {
        throw AppError.tooManyRequests(
          'rate_limited',
          'You are sending requests too quickly. Please wait a moment and try again.',
          taken.retryAfterMs / 1000,
        );
      }
      if (used >= config.dailyTokens) {
        const t = now().getTime();
        const untilMidnightUtc = (Math.floor(t / DAY_MS) + 1) * DAY_MS - t;
        throw AppError.tooManyRequests(
          'daily_token_budget_exceeded',
          'You have used your daily allowance. It resets at midnight UTC.',
          untilMidnightUtc / 1000,
        );
      }
    },

    async recordTokens(userId, tokens) {
      if (tokens <= 0) return;
      const key = budgetKey(userId);
      try {
        await redis.multi().incrby(key, tokens).expire(key, BUDGET_KEY_TTL_SECONDS).exec();
      } catch (err) {
        logger.warn({ err }, 'could not record tokens in the daily budget (Redis)');
      }
    },

    async lockConversation(userId, conversationId) {
      let lock: Lock | undefined;
      try {
        lock = await locks.acquire(`limits:lock:${userId}:${conversationId}`);
      } catch (err) {
        logger.warn({ err }, 'conversation lock unavailable (Redis): going on without it');
        return NO_LOCK;
      }
      if (!lock) {
        throw new AppError(
          'conversation_busy',
          409,
          'Another message in this conversation is still being answered. Wait for it to finish.',
        );
      }
      return lock;
    },
  };
}
