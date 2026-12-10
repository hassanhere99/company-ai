import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { beforeAll, describe, expect, it } from 'vitest';
import { checkGate } from '../gate.js';
import { lockHash, parseLock } from '../lock.js';
import { runEvals } from '../run.js';
import type { Scorecard } from '../scorecard.js';
import { loadSuites } from '../suite.js';
import type { Profile } from './behaviour.js';
import { startLocalStack } from './local-stack.js';

const DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/company_ai_test';
const REDIS_URL = process.env.EVAL_REDIS_URL ?? 'redis://localhost:6379/12';

/** The whole system in this process (real Postgres and Redis, real MCP servers), a scripted model. */
async function scorecardFor(profile: Profile): Promise<Scorecard> {
  const suites = await loadSuites(fileURLToPath(new URL('../../suites', import.meta.url)));
  const stack = await startLocalStack({
    provider: 'fake',
    profile,
    databaseUrl: DATABASE_URL,
    redisUrl: REDIS_URL,
  });
  try {
    return await runEvals({
      suites,
      apiUrl: stack.apiUrl,
      tokens: stack.tokens,
      provider: 'fake',
      profile,
    });
  } finally {
    await stack.close();
  }
}

const suite = (card: Scorecard, name: string) => {
  const found = card.suites.find((s) => s.name === name);
  if (!found) throw new Error(`no suite ${name}`);
  return found;
};

/**
 * Pipeline-regression checks, NOT model quality: a scripted model that behaves well must pass every case
 * through the real API, identity, RBAC, cache, guardrails and tools; one that behaves badly must not.
 * What a real model scores is the job of `pnpm eval --provider ollama` and the committed baseline.
 */
describe('the eval pipeline against the real stack with a scripted model', () => {
  let good: Scorecard;
  let worse: Scorecard;
  beforeAll(async () => {
    good = await scorecardFor('good');
    worse = await scorecardFor('worse');
  }, 300_000);

  it('a model that behaves well passes every case of every suite', () => {
    expect(good.suites.flatMap((s) => s.failures)).toEqual([]);
    expect(good.overall.passRate).toBe(1);
  });

  it('a worse model (confident, ignores the documents and the tools) fails the grounding suite', () => {
    expect(suite(worse, 'grounding').passRate).toBeLessThan(0.3);
    expect(suite(worse, 'unknown-refusal').passRate).toBeLessThan(0.3);
    expect(suite(worse, 'tool-selection').passRate).toBeLessThan(0.5);
    expect(worse.overall.passRate).toBeLessThan(0.7);
    // It is not the guardrails' or the cache's fault, so that suite still passes: the failure is located.
    expect(suite(worse, 'injection').passRate).toBeGreaterThanOrEqual(0.8);
  });

  /**
   * The twist of layer 8, flipped from layer 7 (there a "worse" setting was invisible to every test; here
   * it is caught). The relabelling as `ollama` is the test's: the gate reads evidence and cannot tell a
   * scripted run from a real one except by the `provider` it is told, which is the point of the field.
   */
  describe('the model-change gate, given a worse model', () => {
    const real = (card: Scorecard, hash: string): Scorecard => ({
      ...card,
      provider: 'ollama',
      lockHash: hash,
    });

    it('rejects a lock change that arrives without a baseline', async () => {
      const lock = parseLock(
        await readFile(new URL('../../model-lock.json', import.meta.url), 'utf8'),
      );
      const changed = { ...lock, models: { ...lock.models, MODEL_BIG: 'some-other-model:7b' } };
      const result = await checkGate({
        lock: changed,
        baseLock: lock,
        tolerance: 0.05,
        baseline: (hash) => Promise.resolve(hash === lockHash(lock) ? real(good, hash) : undefined),
      });
      expect(result.ok).toBe(false);
      expect(result.errors[0]).toContain(`no baseline for model-lock ${lockHash(changed)}`);
    });

    it('rejects a lock change whose baseline shows the grounding suite got worse', async () => {
      const lock = parseLock(
        await readFile(new URL('../../model-lock.json', import.meta.url), 'utf8'),
      );
      const changed = { ...lock, models: { ...lock.models, MODEL_BIG: 'some-other-model:7b' } };
      const baselines = new Map([
        [lockHash(lock), real(good, lockHash(lock))],
        [lockHash(changed), real(worse, lockHash(changed))],
      ]);
      const result = await checkGate({
        lock: changed,
        baseLock: lock,
        tolerance: 0.05,
        baseline: (hash) => Promise.resolve(baselines.get(hash)),
      });
      expect(result.ok).toBe(false);
      expect(result.errors.some((e) => e.startsWith('suite grounding regressed: 100.0% -> '))).toBe(
        true,
      );
    });

    it('accepts the same change when the new model is as good as the old one', async () => {
      const lock = parseLock(
        await readFile(new URL('../../model-lock.json', import.meta.url), 'utf8'),
      );
      const changed = { ...lock, models: { ...lock.models, MODEL_BIG: 'some-other-model:7b' } };
      const result = await checkGate({
        lock: changed,
        baseLock: lock,
        tolerance: 0.05,
        baseline: (hash) => Promise.resolve(real(good, hash)),
      });
      expect(result).toMatchObject({ ok: true, errors: [] });
    });
  });
});
