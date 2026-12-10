import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { writeBaseline } from './baseline.js';
import { buildScorecard } from './scorecard.js';

const card = (provider: string) =>
  buildScorecard({
    provider,
    suites: [{ name: 'grounding', total: 8, passed: 8, passRate: 1, failures: [] }],
  });
const dir = () => mkdtemp(join(tmpdir(), 'baselines-'));

describe('writeBaseline', () => {
  it('files a real-model run under the hash of the lock', async () => {
    const d = await dir();
    const file = await writeBaseline({
      dir: d,
      card: card('ollama'),
      lockHash: 'abc',
      overrides: {},
      provisional: false,
    });
    expect(file).toBe(join(d, 'abc.json'));
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      provider: 'ollama',
      lockHash: 'abc',
    });
    expect(JSON.parse(await readFile(file, 'utf8'))).not.toHaveProperty('provisional');
  });

  it('marks a fake run provisional, and refuses to pass one off as real', async () => {
    const d = await dir();
    await expect(
      writeBaseline({
        dir: d,
        card: card('fake'),
        lockHash: 'abc',
        overrides: {},
        provisional: false,
      }),
    ).rejects.toThrow(/measures the pipeline, not a model/);
    const file = await writeBaseline({
      dir: d,
      card: card('fake'),
      lockHash: 'abc',
      overrides: {},
      provisional: true,
    });
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      provider: 'fake',
      provisional: true,
    });
  });

  it('refuses --provisional for a real run, and a run whose settings differ from the lock', async () => {
    const d = await dir();
    await expect(
      writeBaseline({
        dir: d,
        card: card('ollama'),
        lockHash: 'abc',
        overrides: {},
        provisional: true,
      }),
    ).rejects.toThrow(/for fake runs/);
    await expect(
      writeBaseline({
        dir: d,
        card: card('ollama'),
        lockHash: 'abc',
        overrides: { MODEL_BIG: 'x' },
        provisional: false,
      }),
    ).rejects.toThrow(/MODEL_BIG differ from evals\/model-lock\.json/);
    expect(await readdir(d)).toEqual([]);
  });
});
