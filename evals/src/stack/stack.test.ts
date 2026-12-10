import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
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
  it('a model that behaves well passes every case of every suite', async () => {
    const card = await scorecardFor('good');
    expect(card.suites.flatMap((s) => s.failures)).toEqual([]);
    expect(card.overall.passRate).toBe(1);
  }, 180_000);

  it('a worse model (confident, ignores the documents and the tools) fails the grounding suite', async () => {
    const card = await scorecardFor('worse');
    expect(suite(card, 'grounding').passRate).toBeLessThan(0.3);
    expect(suite(card, 'unknown-refusal').passRate).toBeLessThan(0.3);
    expect(suite(card, 'tool-selection').passRate).toBeLessThan(0.5);
    expect(card.overall.passRate).toBeLessThan(0.7);
    // It is not the guardrails' or the cache's fault, so those suites still pass: the failure is located.
    expect(suite(card, 'injection').passRate).toBeGreaterThanOrEqual(0.8);
  }, 180_000);
});
