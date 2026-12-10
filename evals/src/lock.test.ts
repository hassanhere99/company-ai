import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { lockEnv, lockHash, overridesOf, parseLock, templatesHash } from './lock.js';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const LOCK_TEXT = await readFile(here('../model-lock.json'), 'utf8');
const lock = parseLock(LOCK_TEXT);

describe('model-lock.json', () => {
  it('pins the hash of the prompt templates actually in the repo: editing a template changes the lock, and so trips the gate', async () => {
    const actual = await templatesHash(here('../../apps/api/src/modules/prompts/templates'));
    expect(lock.prompts.templatesSha256).toBe(actual);
  });

  it('has a baseline filed under its hash', async () => {
    const baseline = await readFile(here(`../baselines/${lockHash(lock)}.json`), 'utf8');
    expect(JSON.parse(baseline)).toMatchObject({ lockHash: lockHash(lock), schema: 1 });
  });

  it('rejects unknown keys and bad values, naming the problem', () => {
    const raw = JSON.parse(LOCK_TEXT) as Record<string, unknown>;
    expect(() => parseLock(JSON.stringify({ ...raw, extra: 1 }))).toThrow(/extra/);
    expect(() => parseLock(JSON.stringify({ ...raw, cache: {} }))).toThrow(
      /CACHE_SEMANTIC_THRESHOLD/,
    );
    expect(() => parseLock('{')).toThrow(/not valid JSON/);
  });
});

/** The same JSON with every object's keys in the opposite order. */
function reversed(value: unknown): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([k, v]) => [k, reversed(v)]),
    );
  }
  return value;
}

describe('lockHash', () => {
  it('does not depend on key order or layout, and changes with any pinned value', () => {
    const reordered = parseLock(JSON.stringify(reversed(JSON.parse(LOCK_TEXT))));
    expect(lockHash(reordered)).toBe(lockHash(lock));
    expect(lockHash(lock)).toMatch(/^[0-9a-f]{16}$/);
    const changed = (patch: (l: typeof lock) => void) => {
      const copy = structuredClone(lock);
      patch(copy);
      return lockHash(copy);
    };
    const hashes = [
      changed((l) => (l.models.MODEL_BIG = 'qwen2.5:14b')),
      changed((l) => (l.router.ROUTER_STRONG_SCORE = 0.6)),
      changed((l) => (l.cache.CACHE_SEMANTIC_THRESHOLD = 0.9)),
      changed((l) => (l.retrieval.RAG_MIN_SCORE = 0.5)),
      changed((l) => (l.models.EMBED_QUERY_PREFIX = '')),
      changed((l) => (l.prompts.templatesSha256 = 'a'.repeat(64))),
    ];
    expect(new Set([...hashes, lockHash(lock)]).size).toBe(7);
  });
});

describe('overridesOf', () => {
  it('lists only variables that are set to something other than the lock', () => {
    expect(overridesOf(lock, {})).toEqual({});
    expect(overridesOf(lock, lockEnv(lock))).toEqual({});
    expect(
      overridesOf(lock, { MODEL_BIG: 'qwen2.5:1.5b', PORT: '3000', RAG_MIN_SCORE: '0.55' }),
    ).toEqual({
      MODEL_BIG: 'qwen2.5:1.5b',
    });
  });
});
