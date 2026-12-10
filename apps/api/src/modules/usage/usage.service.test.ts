import { randomUUID } from 'node:crypto';
import type { Role } from '@company-ai/contracts';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL } from '../../../test/test-env.js';
import { createDb, type Db } from '../../core/db.js';
import { createHttpApp } from '../../core/http.js';
import { createLogger } from '../../core/logger.js';
import { createDevIdentity } from '../identity/index.js';
import { createUsageRoutes, createUsageService, type LlmCallEntry } from './index.js';
import { llmCalls } from './usage.schema.js';

const { db, close } = createDb(TEST_DATABASE_URL);
const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const service = createUsageService({ db, logger });
afterAll(close);
beforeEach(async () => {
  await db.delete(llmCalls);
});

const window = () => ({ from: new Date(Date.now() - 60_000), to: new Date(Date.now() + 60_000) });

function call(overrides: Partial<LlmCallEntry> = {}): LlmCallEntry {
  return {
    requestId: randomUUID(),
    userSub: 'alice',
    model: 'small-model',
    route: 'small',
    reason: 'strong_context',
    promptTokens: 100,
    completionTokens: 20,
    latencyMs: 50,
    cacheResult: 'miss',
    ...overrides,
  };
}

describe('record and summary', () => {
  it('counts calls, tokens by model, cache hits and the hit rate', async () => {
    const hitRequest = randomUUID();
    await service.record(call({ requestId: hitRequest, cacheResult: 'miss' }));
    await service.record(
      call({
        cacheResult: 'miss',
        model: 'big-model',
        route: 'big',
        promptTokens: 400,
        completionTokens: 80,
      }),
    );
    await service.record(
      call({
        cacheResult: 'exact',
        route: undefined,
        reason: 'cache_exact',
        promptTokens: 0,
        completionTokens: 0,
      }),
    );
    await service.record(
      call({
        cacheResult: 'exact',
        route: undefined,
        reason: 'cache_exact',
        promptTokens: 0,
        completionTokens: 0,
      }),
    );
    await service.record(
      call({
        cacheResult: 'semantic',
        route: undefined,
        reason: 'cache_semantic',
        promptTokens: 0,
        completionTokens: 0,
      }),
    );
    await service.record(call({ cacheResult: 'skipped' })); // a follow-up: the cache was not asked

    const s = await service.summary(window());

    expect(s.requests).toBe(6);
    expect(s.modelCalls).toBe(3); // small miss, big miss, skipped: the three hits are not model calls
    expect(s.cache).toEqual({ exact: 2, semantic: 1, misses: 2, hitRate: 3 / 5 });
    expect(s.byModel).toEqual([
      { model: 'big-model', calls: 1, promptTokens: 400, completionTokens: 80 },
      { model: 'small-model', calls: 2, promptTokens: 200, completionTokens: 40 },
    ]);
  });

  it('an escalated turn is two rows but one request, one miss, and one escalation', async () => {
    const requestId = randomUUID();
    await service.record(call({ requestId, outcome: 'refusal' }));
    await service.record(
      call({
        requestId,
        model: 'big-model',
        route: 'big',
        escalated: true,
        reason: 'strong_context',
      }),
    );

    const s = await service.summary(window());

    expect(s.requests).toBe(1);
    expect(s.modelCalls).toBe(2);
    expect(s.cache.misses).toBe(1);
    expect(s.escalations).toBe(1);
  });

  it('is empty, not an error, when nothing happened in the window', async () => {
    const s = await service.summary(window());
    expect(s).toMatchObject({
      requests: 0,
      modelCalls: 0,
      cache: { exact: 0, semantic: 0, misses: 0, hitRate: 0 },
      escalations: 0,
      byModel: [],
    });
  });

  it('only counts rows inside the window', async () => {
    await service.record(call());
    const past = { from: new Date(Date.now() - 3_600_000), to: new Date(Date.now() - 1_800_000) };
    expect((await service.summary(past)).requests).toBe(0);
  });

  it('never throws when the database is down: the failure is logged and the chat goes on', async () => {
    const broken = createUsageService({
      db: {
        insert: () => {
          throw new Error('connection refused to 10.0.0.5:5432');
        },
      } as unknown as Db,
      logger,
    });
    await expect(broken.record(call())).resolves.toBeUndefined();
  });

  it('stores the router reason and the outcome, and no text', async () => {
    await service.record(call({ reason: 'write_tool_likely', outcome: 'error' }));
    const [row] = await db.select().from(llmCalls);
    expect(row).toMatchObject({ reason: 'write_tool_likely', outcome: 'error', escalated: false });
    expect(Object.keys(row ?? {})).not.toContain('content');
  });
});

describe('GET /admin/usage/summary', () => {
  function appFor(roles: Role[]) {
    const app = createHttpApp(logger);
    app.use(
      '/admin/*',
      createDevIdentity({
        devUserId: 'u1',
        devUserName: 'U',
        devUserEmail: 'u@acme.test',
        devUserRoles: roles,
      }),
    );
    app.route('/admin/usage', createUsageRoutes(service));
    return app;
  }

  it.each([['intern'], ['employee'], ['hr']] as [Role][])('is 403 for a %s', async (role) => {
    const res = await appFor([role]).request('/admin/usage/summary');
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { code: 'forbidden' } });
  });

  it('is 403 when admin is one of several roles only if it is really there', async () => {
    expect((await appFor(['hr', 'employee']).request('/admin/usage/summary')).status).toBe(403);
    expect((await appFor(['employee', 'admin']).request('/admin/usage/summary')).status).toBe(200);
  });

  it('is 401 without an identity', async () => {
    const app = createHttpApp(logger);
    app.route('/admin/usage', createUsageRoutes(service));
    expect((await app.request('/admin/usage/summary')).status).toBe(401);
  });

  it('gives an admin the summary of the last 24 hours by default', async () => {
    await service.record(call());
    await service.record(call({ cacheResult: 'exact', route: undefined, reason: 'cache_exact' }));
    const res = await appFor(['admin']).request('/admin/usage/summary');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { requests: number; cache: { hitRate: number } };
    expect(body.requests).toBe(2);
    expect(body.cache.hitRate).toBe(0.5);
  });

  it('takes an explicit window and rejects a bad or oversized one with a 400', async () => {
    const app = appFor(['admin']);
    const ok = await app.request(
      '/admin/usage/summary?from=2020-01-01T00:00:00Z&to=2020-01-02T00:00:00Z',
    );
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { requests: number }).requests).toBe(0);
    for (const q of [
      'from=yesterday',
      'from=2020-01-02T00:00:00Z&to=2020-01-01T00:00:00Z',
      'from=2020-01-01T00:00:00Z&to=2021-01-01T00:00:00Z',
    ]) {
      expect((await app.request(`/admin/usage/summary?${q}`)).status).toBe(400);
    }
  });
});

describe('trace id', () => {
  it('stores the trace id of the request and lists the rows of one trace in order', async () => {
    const traceId = '1'.repeat(32);
    await service.record(call({ traceId, model: 'small-model', outcome: 'refusal' }));
    await service.record(
      call({
        traceId,
        model: 'big-model',
        route: 'big',
        reason: 'escalated_refusal',
        escalated: true,
      }),
    );
    await service.record(call({ traceId: '2'.repeat(32) }));
    const rows = await service.listByTrace(traceId);
    expect(rows.map((r) => [r.model, r.route, r.escalated, r.outcome])).toEqual([
      ['small-model', 'small', false, 'refusal'],
      ['big-model', 'big', true, 'ok'],
    ]);
    expect(await service.listByTrace('3'.repeat(32))).toEqual([]);
  });

  it('refuses a malformed trace id instead of storing it (the write is logged, not thrown)', async () => {
    await service.record(call({ traceId: 'not-a-trace' }));
    expect(await db.select().from(llmCalls)).toHaveLength(0);
  });
});
