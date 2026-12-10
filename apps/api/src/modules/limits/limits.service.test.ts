import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TEST_REDIS_URL } from '../../../test/test-env.js';
import { AppError } from '../../core/errors.js';
import { createRedis } from '../../core/redis.js';
import { createLimitsService, type LimitsConfig } from './index.js';

const redis = createRedis(TEST_REDIS_URL);
beforeAll(async () => {
  // The client refuses commands (no offline queue) until it has connected.
  if (redis.status !== 'ready') await new Promise((resolve) => redis.once('ready', resolve));
});
afterAll(() => {
  redis.disconnect();
});

const warnings: unknown[] = [];
function build(config: Partial<LimitsConfig> = {}, now?: () => Date) {
  return createLimitsService({
    redis,
    config: { requestsPerMinute: 5, dailyTokens: 1000, lockTtlMs: 5000, ...config },
    logger: { warn: (...args: unknown[]) => void warnings.push(args) },
    ...(now ? { now } : {}),
  });
}
const user = () => `user-${randomUUID()}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof AppError)) throw new Error('expected an AppError');
  return err;
}

describe('per-user rate limit (token bucket)', () => {
  it('lets a burst up to the limit through and then answers 429 with Retry-After', async () => {
    const limits = build({ requestsPerMinute: 3 });
    const u = user();
    for (let i = 0; i < 3; i++) await limits.checkRequest(u);

    const err = await rejection(limits.checkRequest(u));

    expect(err).toMatchObject({ status: 429, code: 'rate_limited' });
    // 3 per minute = one token every 20 seconds
    expect(Number(err.headers?.['Retry-After'])).toBeGreaterThanOrEqual(1);
    expect(Number(err.headers?.['Retry-After'])).toBeLessThanOrEqual(20);
  });

  it('keeps users apart: one user using up their bucket does not slow anyone else', async () => {
    const limits = build({ requestsPerMinute: 1 });
    const [a, b] = [user(), user()];
    await limits.checkRequest(a);
    expect((await rejection(limits.checkRequest(a))).status).toBe(429);
    await expect(limits.checkRequest(b)).resolves.toBeUndefined();
  });

  it('refills over time', async () => {
    const limits = build({ requestsPerMinute: 600 }); // 10 per second
    const u = user();
    await redis.hset(`limits:rate:${u}`, 'tokens', '0', 'ts', String(Date.now())); // an empty bucket
    expect((await rejection(limits.checkRequest(u))).status).toBe(429);
    await sleep(250); // about 2.5 tokens by now
    await expect(limits.checkRequest(u)).resolves.toBeUndefined();
  });

  it('is atomic: 50 concurrent requests against a bucket of 10 let exactly 10 through', async () => {
    const limits = build({ requestsPerMinute: 10 });
    const u = user();
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, () => limits.checkRequest(u)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(40);
  });

  it('a limit of one per minute still reports a sensible wait', async () => {
    const limits = build({ requestsPerMinute: 1 });
    const u = user();
    await limits.checkRequest(u);
    const err = await rejection(limits.checkRequest(u));
    expect(Number(err.headers?.['Retry-After'])).toBeGreaterThan(50);
  });
});

describe('daily token budget', () => {
  it('refuses with 429 and a Retry-After until midnight UTC once the budget is used', async () => {
    const clock = new Date('2026-06-01T22:30:00Z');
    const limits = build({ dailyTokens: 500, requestsPerMinute: 100 }, () => clock);
    const u = user();
    await limits.checkRequest(u);
    await limits.recordTokens(u, 300);
    await limits.checkRequest(u); // 300 < 500: still fine
    await limits.recordTokens(u, 250);

    const err = await rejection(limits.checkRequest(u));

    expect(err).toMatchObject({ status: 429, code: 'daily_token_budget_exceeded' });
    expect(err.headers?.['Retry-After']).toBe(String(90 * 60)); // 22:30 to 00:00
  });

  it('starts again the next UTC day', async () => {
    let clock = new Date('2026-06-01T23:59:00Z');
    const limits = build({ dailyTokens: 100, requestsPerMinute: 100 }, () => clock);
    const u = user();
    await limits.recordTokens(u, 100);
    expect((await rejection(limits.checkRequest(u))).status).toBe(429);
    clock = new Date('2026-06-02T00:00:01Z');
    await expect(limits.checkRequest(u)).resolves.toBeUndefined();
  });

  it('counts per user, and ignores zero or negative amounts', async () => {
    const limits = build({ dailyTokens: 100, requestsPerMinute: 100 });
    const [a, b] = [user(), user()];
    await limits.recordTokens(a, 100);
    await limits.recordTokens(b, 0);
    await limits.recordTokens(b, -5);
    expect((await rejection(limits.checkRequest(a))).status).toBe(429);
    await expect(limits.checkRequest(b)).resolves.toBeUndefined();
  });
});

describe('conversation lock', () => {
  it('lets one turn in and answers 409 to a second one until the first is done', async () => {
    const limits = build();
    const [u, conv] = [user(), randomUUID()];
    const lock = await limits.lockConversation(u, conv);

    const err = await rejection(limits.lockConversation(u, conv));
    expect(err).toMatchObject({ status: 409, code: 'conversation_busy' });

    await lock.release();
    const again = await limits.lockConversation(u, conv);
    await again.release();
  });

  it("locks per conversation, and per user: nobody can lock someone else's conversation", async () => {
    const limits = build();
    const [a, b, conv] = [user(), user(), randomUUID()];
    const mine = await limits.lockConversation(a, conv);
    const other = await limits.lockConversation(user(), randomUUID()); // another conversation
    const theirs = await limits.lockConversation(b, conv); // same id, another user: their own key
    await Promise.all([mine.release(), other.release(), theirs.release()]);
  });

  it('exactly one of many concurrent turns gets the lock', async () => {
    const limits = build();
    const [u, conv] = [user(), randomUUID()];
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => limits.lockConversation(u, conv)),
    );
    const won = results.filter((r) => r.status === 'fulfilled');
    expect(won).toHaveLength(1);
    await (won[0] as PromiseFulfilledResult<{ release(): Promise<void> }>).value.release();
  });

  it('a lock whose owner died expires on its own', async () => {
    const limits = build({ lockTtlMs: 100 });
    const [u, conv] = [user(), randomUUID()];
    await limits.lockConversation(u, conv); // never released
    expect((await rejection(limits.lockConversation(u, conv))).status).toBe(409);
    await sleep(150);
    await (await limits.lockConversation(u, conv)).release();
  });

  it("release is checked by token: a holder whose lock expired cannot free the next holder's", async () => {
    const limits = build({ lockTtlMs: 100 });
    const [u, conv] = [user(), randomUUID()];
    const first = await limits.lockConversation(u, conv);
    await sleep(150); // first expired
    const second = await limits.lockConversation(u, conv);

    await first.release(); // a late release by the old holder

    expect((await rejection(limits.lockConversation(u, conv))).status).toBe(409); // still held
    await second.release();
    await (await limits.lockConversation(u, conv)).release();
  });

  it('keepAlive holds the lock past its TTL for as long as the turn runs, and release stops it', async () => {
    const limits = build({ lockTtlMs: 120 });
    const [u, conv] = [user(), randomUUID()];
    const lock = await limits.lockConversation(u, conv);
    lock.keepAlive();
    await sleep(400); // more than three TTLs
    expect((await rejection(limits.lockConversation(u, conv))).status).toBe(409);

    await lock.release();
    await lock.release(); // twice is fine
    await (await limits.lockConversation(u, conv)).release();
  });
});

describe('when Redis cannot be reached', () => {
  const down = createRedis('redis://127.0.0.1:1'); // nothing listens there
  down.on('error', () => undefined);
  afterAll(() => {
    down.disconnect();
  });
  const limits = createLimitsService({
    redis: down,
    config: { requestsPerMinute: 1, dailyTokens: 1, lockTtlMs: 1000 },
    logger: { warn: (...args: unknown[]) => void warnings.push(args) },
  });

  it('lets requests through and logs it: the limits protect cost, they must not take the chat down', async () => {
    warnings.length = 0;
    await expect(limits.checkRequest('u')).resolves.toBeUndefined();
    await expect(limits.checkRequest('u')).resolves.toBeUndefined(); // no bucket to run dry
    expect(warnings.length).toBeGreaterThanOrEqual(2);
  });

  it('gives a lock that does nothing, and counts no tokens, without throwing', async () => {
    const lock = await limits.lockConversation('u', randomUUID());
    lock.keepAlive();
    await expect(lock.release()).resolves.toBeUndefined();
    await expect(limits.recordTokens('u', 10)).resolves.toBeUndefined();
  });
});
