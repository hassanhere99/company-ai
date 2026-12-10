import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Scorecard } from './scorecard.js';

/**
 * File a scorecard as the baseline of the lock it was measured with: `evals/baselines/<hash>.json`.
 * Only a run with the locked values may become one, and a fake run only as a provisional one.
 */
export async function writeBaseline(options: {
  dir: string;
  card: Scorecard;
  lockHash: string;
  overrides: Record<string, string>;
  provisional: boolean;
}): Promise<string> {
  const { card } = options;
  const overridden = Object.keys(options.overrides);
  if (overridden.length > 0) {
    throw new Error(
      `not a baseline: ${overridden.join(', ')} differ from evals/model-lock.json. A baseline is a measurement of the locked system.`,
    );
  }
  if (card.provider === 'fake' && !options.provisional) {
    throw new Error(
      'a scorecard from the fake provider measures the pipeline, not a model: write it with --provisional, or run --provider ollama',
    );
  }
  if (card.provider !== 'fake' && options.provisional) {
    throw new Error('--provisional is for fake runs; a real-model run is a real baseline');
  }
  const file = join(options.dir, `${options.lockHash}.json`);
  await mkdir(options.dir, { recursive: true });
  const stored: Scorecard = {
    ...card,
    lockHash: options.lockHash,
    ...(options.provisional ? { provisional: true } : {}),
  };
  await writeFile(file, `${JSON.stringify(stored, null, 2)}\n`);
  return file;
}
