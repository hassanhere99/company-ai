import { describe, expect, it } from 'vitest';
import { checkGate, type GateInput } from './gate.js';
import { lockHash, parseLock, type ModelLock } from './lock.js';
import { buildScorecard, type Scorecard } from './scorecard.js';

const lockA: ModelLock = parseLock(
  JSON.stringify({
    schema: 1,
    models: {
      MODEL_SMALL: 'small',
      MODEL_BIG: 'big-1',
      EMBED_MODEL: 'embed',
      EMBED_DOCUMENT_PREFIX: '',
      EMBED_QUERY_PREFIX: '',
    },
    router: {
      ROUTER_STRONG_SCORE: 0.7,
      ROUTER_LONG_MESSAGE_CHARS: 300,
      ROUTER_LONG_CONVERSATION_MESSAGES: 8,
      ROUTER_MAX_CHUNKS_FOR_SMALL: 3,
    },
    cache: { CACHE_SEMANTIC_THRESHOLD: 0.95 },
    retrieval: { RAG_MIN_SCORE: 0.55 },
    prompts: { SYSTEM_PROMPT_VERSION: 'v3', templatesSha256: 'a'.repeat(64) },
  }),
);
const lockB: ModelLock = { ...lockA, models: { ...lockA.models, MODEL_BIG: 'big-2' } };
const [hashA, hashB] = [lockHash(lockA), lockHash(lockB)];

function card(rates: Record<string, number>, patch: Partial<Scorecard> = {}): Scorecard {
  return {
    ...buildScorecard({
      provider: 'ollama',
      suites: Object.entries(rates).map(([name, rate]) => ({
        name,
        total: 10,
        passed: Math.round(rate * 10),
        passRate: rate,
        failures: [],
      })),
    }),
    ...patch,
  };
}

function input(
  lock: ModelLock,
  baseLock: ModelLock | undefined,
  baselines: Record<string, Scorecard>,
): GateInput {
  return { lock, baseLock, tolerance: 0.1, baseline: (h) => Promise.resolve(baselines[h]) };
}

describe('the model-change gate', () => {
  it('rejects a lock with no baseline, and says how to make one', async () => {
    const result = await checkGate(
      input(lockB, lockA, { [hashA]: card({ grounding: 0.9 }, { lockHash: hashA }) }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain(`no baseline for model-lock ${hashB}`);
    expect(result.errors[0]).toContain('pnpm eval --provider ollama --write-baseline');
  });

  it('accepts a change whose baseline is real and no worse than the previous one, within the tolerance', async () => {
    const result = await checkGate(
      input(lockB, lockA, {
        [hashA]: card({ grounding: 0.9, rbac: 1 }, { lockHash: hashA }),
        [hashB]: card({ grounding: 0.85, rbac: 1 }, { lockHash: hashB }),
      }),
    );
    expect(result).toMatchObject({ ok: true, errors: [] });
    expect(result.notes[0]).toContain(`changed ${hashA} -> ${hashB}`);
  });

  it('rejects a change that scores more than the tolerance below the previous baseline on any suite', async () => {
    const result = await checkGate(
      input(lockB, lockA, {
        [hashA]: card({ grounding: 0.9, rbac: 1 }, { lockHash: hashA }),
        [hashB]: card({ grounding: 0.7, rbac: 1 }, { lockHash: hashB }),
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual(['suite grounding regressed: 90.0% -> 70.0% (tolerance 10.0%)']);
  });

  it('rejects a change whose new baseline is missing a suite', async () => {
    const result = await checkGate(
      input(lockB, lockA, {
        [hashA]: card({ grounding: 0.9, rbac: 1 }, { lockHash: hashA }),
        [hashB]: card({ grounding: 0.9 }, { lockHash: hashB }),
      }),
    );
    expect(result.errors).toEqual(['suite rbac is missing from the new baseline']);
  });

  it('rejects a change when the previous baseline is provisional: there is nothing real to compare with', async () => {
    const result = await checkGate(
      input(lockB, lockA, {
        [hashA]: card({ grounding: 1 }, { lockHash: hashA, provider: 'fake', provisional: true }),
        [hashB]: card({ grounding: 1 }, { lockHash: hashB }),
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain('previous baseline');
    expect(result.errors[0]).toContain('provisional');
  });

  it('rejects a change whose own baseline came from the fake provider', async () => {
    const result = await checkGate(
      input(lockB, lockA, {
        [hashA]: card({ grounding: 1 }, { lockHash: hashA }),
        [hashB]: card({ grounding: 1 }, { lockHash: hashB, provider: 'fake', provisional: true }),
      }),
    );
    expect(result.errors[0]).toContain('needs a real-model run');
  });

  it('rejects a baseline filed under a hash that is not the one it was measured with', async () => {
    const result = await checkGate(
      input(lockA, lockA, { [hashA]: card({ grounding: 1 }, { lockHash: hashB }) }),
    );
    expect(result.errors[0]).toContain(`says it was measured with lock ${hashB}`);
  });

  it('passes an unchanged lock and tells you when its baseline is only provisional', async () => {
    const provisional = card(
      { grounding: 1 },
      { lockHash: hashA, provider: 'fake', provisional: true },
    );
    const result = await checkGate(input(lockA, lockA, { [hashA]: provisional }));
    expect(result.ok).toBe(true);
    expect(result.notes.join('\n')).toContain('provisional');
    expect(result.notes.join('\n')).toContain('before the next model change');
  });

  it('with no earlier lock (the file is new), only needs a baseline to exist', async () => {
    expect(
      (await checkGate(input(lockA, undefined, { [hashA]: card({ g: 1 }, { lockHash: hashA }) })))
        .ok,
    ).toBe(true);
    expect((await checkGate(input(lockA, undefined, {}))).ok).toBe(false);
  });
});
