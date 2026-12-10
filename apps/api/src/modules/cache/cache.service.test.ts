import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from '../../../test/test-env.js';
import { createDb } from '../../core/db.js';
import { createRedis } from '../../core/redis.js';
import { createFakeProvider } from '../llm/index.js';
import {
  createCacheService,
  type CacheabilityFacts,
  type CacheConfig,
  type CacheContext,
  type CacheServiceDeps,
  type StoreInput,
} from './index.js';
import { semanticCache } from './cache.schema.js';

const { db, close } = createDb(TEST_DATABASE_URL);
const redis = createRedis(TEST_REDIS_URL);
beforeAll(async () => {
  if (redis.status !== 'ready') await new Promise((resolve) => redis.once('ready', resolve));
});
afterAll(async () => {
  redis.disconnect();
  await close();
});
beforeEach(async () => {
  await db.delete(semanticCache);
});

const fake = createFakeProvider();
/** The fake embedder (hashed bag of words), with the query prefix retrieval would add. */
const embedWords = vi.fn(
  async (text: string) => (await fake.embed([`search_query: ${text}`], 'm'))[0] ?? [],
);

const config: CacheConfig = {
  ttlSeconds: 60,
  semanticThreshold: 0.95,
  semanticEnabled: true,
  embeddingIdentity: 'fake:nomic-embed-text',
};

const warnings: unknown[][] = [];
const logger = { warn: (...a: unknown[]) => void warnings.push(a) };

function build(
  over: Partial<CacheConfig> = {},
  embed: CacheServiceDeps['embedQuery'] = embedWords,
  now?: () => Date,
) {
  return createCacheService({
    db,
    redis,
    embedQuery: embed,
    config: { ...config, ...over },
    logger,
    ...(now ? { now } : {}),
  });
}

const clean: CacheabilityFacts = {
  historyMessages: 0,
  inputDecision: 'allow',
  toolCalls: 0,
  completion: 'completed',
  answer: 'x',
  askerIdentifiers: [],
};

/** A fresh scope per test, so tests do not see each other's Redis entries. */
function scope(): CacheContext {
  return {
    roles: ['employee'],
    generation: 1,
    promptHash: `prompt-${randomUUID()}`,
    language: 'en',
  };
}
const MODELS = ['small-model', 'big-model'];
const CITATION = {
  n: 1,
  documentId: 'doc-1',
  chunkId: 'chunk-1',
  title: 'Leave Policy',
  headingPath: 'Leave Policy > Sick leave',
  score: 0.8,
};

function entry(ctx: CacheContext, message: string, over: Partial<StoreInput> = {}): StoreInput {
  return {
    ...ctx,
    message,
    model: 'small-model',
    answer: `Answer to: ${message}`,
    citations: [CITATION],
    facts: { ...clean, answer: `Answer to: ${message}` },
    ...over,
  };
}

describe('exact cache', () => {
  it('serves what was stored to a later identical question in the same scope, with its citations', async () => {
    const cache = build();
    const ctx = scope();
    expect(await cache.store(entry(ctx, 'hi'))).toEqual({ cacheable: true });

    const { hit } = await cache.lookup({ ...ctx, message: 'hi', models: MODELS });

    expect(hit).toMatchObject({
      kind: 'exact',
      answer: 'Answer to: hi',
      model: 'small-model',
      citations: [CITATION],
      similarity: 1,
    });
  });

  it('finds the entry through the normalised text: case, spacing and trailing punctuation do not matter', async () => {
    const cache = build({ semanticEnabled: false });
    const ctx = scope();
    await cache.store(entry(ctx, 'What is the sick leave policy?'));
    for (const variant of [
      'what is the sick leave policy',
      '  WHAT IS THE SICK  LEAVE POLICY?! ',
      'What is the sick leave policy...',
    ]) {
      expect((await cache.lookup({ ...ctx, message: variant, models: MODELS })).hit?.kind).toBe(
        'exact',
      );
    }
    expect(
      (await cache.lookup({ ...ctx, message: 'what is the annual leave policy', models: MODELS }))
        .hit,
    ).toBeUndefined();
  });

  it('does not embed the question when the exact cache already has the answer', async () => {
    const embed = vi.fn(embedWords);
    const cache = build({}, embed);
    const ctx = scope();
    await cache.store(entry(ctx, 'hello'));
    embed.mockClear();
    await cache.lookup({ ...ctx, message: 'hello', models: MODELS });
    expect(embed).not.toHaveBeenCalled();
  });

  it('expires after the TTL', async () => {
    const cache = build({ ttlSeconds: 1, semanticEnabled: false });
    const ctx = scope();
    await cache.store(entry(ctx, 'hi'));
    expect((await cache.lookup({ ...ctx, message: 'hi', models: MODELS })).hit).toBeDefined();
    await new Promise((r) => setTimeout(r, 1200));
    expect((await cache.lookup({ ...ctx, message: 'hi', models: MODELS })).hit).toBeUndefined();
  });

  it('ignores an entry that is not valid JSON of the right shape, and says so in the log', async () => {
    const cache = build({ semanticEnabled: false });
    const ctx = scope();
    const message = `a question nobody else asked ${randomUUID()}`;
    await cache.store(entry(ctx, message));
    const keys = await redis.keys('cache:v1:exact:*');
    const mine = (await Promise.all(keys.map(async (k) => [k, await redis.get(k)] as const))).find(
      ([, v]) => v?.includes(message),
    );
    await redis.set(mine?.[0] ?? '', JSON.stringify({ answer: 5 }));
    warnings.length = 0;

    expect((await cache.lookup({ ...ctx, message, models: MODELS })).hit).toBeUndefined();
    expect(warnings.length).toBeGreaterThan(0);
  });
});

describe('scope: two askers share an entry only if their scopes are identical', () => {
  async function stored() {
    const cache = build();
    const ctx = scope();
    await cache.store(entry(ctx, 'what is the salary band for engineers'));
    const ask = (over: Partial<CacheContext> & { models?: string[] } = {}) =>
      cache.lookup({
        ...ctx,
        ...over,
        message: 'what is the salary band for engineers',
        models: over.models ?? MODELS,
      });
    return { cache, ctx, ask };
  }

  it('finds it with the same scope', async () => {
    const { ask } = await stored();
    expect((await ask()).hit).toBeDefined();
  });

  it.each([
    ['another role set', { roles: ['intern'] }],
    ['a superset of the roles', { roles: ['employee', 'hr'] }],
    ['no roles', { roles: [] }],
    ['a newer knowledge-base generation', { generation: 2 }],
    ['another prompt hash', { promptHash: 'changed' }],
    ['another language', { language: 'roman-ur' }],
    ['no configured model that made it', { models: ['some-other-model'] }],
  ] as [string, Partial<CacheContext> & { models?: string[] }][])(
    'misses, in both caches, with %s',
    async (_name, change) => {
      const { ask } = await stored();
      const result = await ask(change);
      expect(result.hit).toBeUndefined();
    },
  );

  it('the same roles in another order are the same scope', async () => {
    const cache = build();
    const ctx = { ...scope(), roles: ['hr', 'employee'] };
    await cache.store(entry(ctx, 'hi'));
    const { hit } = await cache.lookup({
      ...ctx,
      roles: ['employee', 'hr'],
      message: 'hi',
      models: MODELS,
    });
    expect(hit?.kind).toBe('exact');
  });

  it('an answer made by the big model is found while the big model is configured (even if the small one changed)', async () => {
    const cache = build();
    const ctx = scope();
    await cache.store(entry(ctx, 'hi', { model: 'big-model' }));
    expect(
      (await cache.lookup({ ...ctx, message: 'hi', models: ['new-small-model', 'big-model'] })).hit,
    ).toMatchObject({ model: 'big-model' });
    expect(
      (await cache.lookup({ ...ctx, message: 'hi', models: ['new-small-model', 'new-big-model'] }))
        .hit,
    ).toBeUndefined();
  });
});

describe('store: only what checkCacheable allows', () => {
  it.each([
    ['a follow-up', { historyMessages: 2 }, 'follow_up'],
    ['a flagged input', { inputDecision: 'flag' as const }, 'flagged_input'],
    ['a tool turn', { toolCalls: 1 }, 'used_tools'],
    ['an interrupted answer', { completion: 'interrupted' as const }, 'incomplete'],
    ['a canary-cut answer', { completion: 'canary_cut' as const }, 'incomplete'],
  ])('refuses %s and writes nothing anywhere', async (_name, change, reason) => {
    const cache = build();
    const ctx = scope();
    const result = await cache.store(
      entry(ctx, 'unique question one', { facts: { ...clean, ...change } }),
    );
    expect(result).toEqual({ cacheable: false, reason });
    expect(
      (await cache.lookup({ ...ctx, message: 'unique question one', models: MODELS })).hit,
    ).toBeUndefined();
    expect(await db.select().from(semanticCache)).toHaveLength(0);
  });
});

describe('semantic cache', () => {
  it('serves a near-identical question above the threshold, and not an unrelated one below it', async () => {
    const cache = build();
    const ctx = scope();
    await cache.store(entry(ctx, 'what is the salary band for senior engineers'));

    const near = await cache.lookup({
      ...ctx,
      message: 'salary bands for senior engineers?',
      models: MODELS,
    });
    expect(near.hit).toMatchObject({
      kind: 'semantic',
      answer: expect.stringContaining('salary band') as string,
    });
    expect(near.hit?.similarity).toBeGreaterThanOrEqual(0.95);

    const far = await cache.lookup({
      ...ctx,
      message: 'how do I reset my laptop password',
      models: MODELS,
    });
    expect(far.hit).toBeUndefined();
    expect(far.queryEmbedding).toHaveLength(768); // handed back so retrieval need not embed again
  });

  /** Unit vectors at a chosen angle: cos(angle) is exactly their similarity. */
  const at = (angle: number) => {
    const v = new Array<number>(768).fill(0);
    v[0] = Math.cos(angle);
    v[1] = Math.sin(angle);
    return v;
  };
  const similarity = (s: number) => Math.acos(s);

  it('the threshold is inclusive and a hair below it misses', async () => {
    const vectors = new Map<string, number[]>([
      ['stored question', at(0)],
      ['just above', at(similarity(0.9505))],
      ['just below', at(similarity(0.9495))],
    ]);
    const embed = (t: string) => Promise.resolve(vectors.get(t) ?? at(Math.PI / 2));
    const cache = build({}, embed);
    const ctx = scope();
    await cache.store(entry(ctx, 'stored question'));

    expect((await cache.lookup({ ...ctx, message: 'just above', models: MODELS })).hit?.kind).toBe(
      'semantic',
    );
    expect(
      (await cache.lookup({ ...ctx, message: 'just below', models: MODELS })).hit,
    ).toBeUndefined();
    // a lower threshold lets the second one in: the threshold is the only difference
    const lenient = build({ semanticThreshold: 0.9 }, embed);
    expect(
      (await lenient.lookup({ ...ctx, message: 'just below', models: MODELS })).hit?.kind,
    ).toBe('semantic');
  });

  it('only looks inside the scope: an identical vector stored for another role set is invisible', async () => {
    const same = () => Promise.resolve(at(0));
    const cache = build({}, same);
    const hr = { ...scope(), roles: ['hr'] };
    await cache.store(entry(hr, 'salary bands'));

    const intern = { ...hr, roles: ['intern'] };
    const result = await cache.lookup({ ...intern, message: 'salary bands', models: MODELS });
    expect(result.hit).toBeUndefined();
    // ...and the stored row really is a perfect match for the vector, so scope is the only reason
    const own = await cache.lookup({ ...hr, message: 'salary banDS??', models: MODELS });
    expect(own.hit?.kind).toBe('exact'); // normalised text: exact hit first
    const ownSemantic = await cache.lookup({
      ...hr,
      message: 'completely different words',
      models: MODELS,
    });
    expect(ownSemantic.hit?.kind).toBe('semantic');
  });

  it('ignores rows made by another embedding model', async () => {
    const same = () => Promise.resolve(at(0));
    const ctx = scope();
    await build({ embeddingIdentity: 'ollama:nomic-embed-text' }, same).store(entry(ctx, 'q one'));

    const mine = build({ embeddingIdentity: 'fake:nomic-embed-text' }, same);
    expect((await mine.lookup({ ...ctx, message: 'q two', models: MODELS })).hit).toBeUndefined();
    const theirs = build({ embeddingIdentity: 'ollama:nomic-embed-text' }, same);
    expect((await theirs.lookup({ ...ctx, message: 'q two', models: MODELS })).hit?.kind).toBe(
      'semantic',
    );
  });

  it('ignores expired rows, and sweep deletes them', async () => {
    const same = () => Promise.resolve(at(0));
    let clock = new Date('2026-06-01T10:00:00Z');
    const cache = build({ ttlSeconds: 60 }, same, () => clock);
    const ctx = scope();
    await cache.store(entry(ctx, 'q one'));

    clock = new Date('2026-06-01T10:00:30Z');
    expect((await cache.lookup({ ...ctx, message: 'q two', models: MODELS })).hit?.kind).toBe(
      'semantic',
    );
    expect(await cache.sweep()).toBe(0);

    clock = new Date('2026-06-01T10:01:01Z');
    expect((await cache.lookup({ ...ctx, message: 'q two', models: MODELS })).hit).toBeUndefined();
    expect(await db.select().from(semanticCache)).toHaveLength(1); // still there until swept
    expect(await cache.sweep()).toBe(1);
    expect(await db.select().from(semanticCache)).toHaveLength(0);
  });

  it('is off when semanticEnabled is false: no embedding call, no row', async () => {
    const embed = vi.fn(embedWords);
    const cache = build({ semanticEnabled: false }, embed);
    const ctx = scope();
    await cache.store(entry(ctx, 'hello'));
    await cache.lookup({ ...ctx, message: 'hello again', models: MODELS });
    expect(embed).not.toHaveBeenCalled();
    expect(await db.select().from(semanticCache)).toHaveLength(0);
  });

  it('reuses the embedding it was given when storing', async () => {
    const embed = vi.fn(embedWords);
    const cache = build({}, embed);
    const ctx = scope();
    const { queryEmbedding } = await cache.lookup({
      ...ctx,
      message: 'a question',
      models: MODELS,
    });
    embed.mockClear();
    await cache.store(entry(ctx, 'a question', { queryEmbedding: queryEmbedding ?? [] }));
    expect(embed).not.toHaveBeenCalled();
  });
});

describe('the cache is an optimisation: its failures are misses, never errors', () => {
  it('a failing embedding model is a miss', async () => {
    const cache = build({}, () => Promise.reject(new Error('ollama is down at 10.0.0.9:11434')));
    const result = await cache.lookup({ ...scope(), message: 'never seen', models: MODELS });
    expect(result).toEqual({});
  });

  it('a failing write is reported as failed, not thrown', async () => {
    const cache = build({ semanticEnabled: true }, () => Promise.reject(new Error('down')));
    const result = await cache.store(entry(scope(), 'x question'));
    expect(result).toEqual({ cacheable: true, failed: true });
  });
});
