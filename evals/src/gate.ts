import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { lockHash, parseLock, type ModelLock } from './lock.js';
import { ScorecardSchema, type Scorecard } from './scorecard.js';

export const GateConfigSchema = z.object({
  /** How far below the previous baseline a suite's pass rate may fall (0.05 = five points). */
  tolerance: z.number().min(0).max(1),
});

export interface GateInput {
  /** The lock in the working tree. */
  lock: ModelLock;
  /** The lock on the branch being merged into (undefined: there was none). */
  baseLock: ModelLock | undefined;
  /** Read `<hash>.json` from the baselines folder; undefined when there is no such file. */
  baseline: (hash: string) => Promise<Scorecard | undefined>;
  tolerance: number;
}

export interface GateResult {
  ok: boolean;
  /** One line per finding, errors first. */
  errors: string[];
  notes: string[];
}

const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

/**
 * The model-change gate. Pure: it is given the two locks and a way to read baselines.
 *
 * A baseline is evidence, not a promise: a scorecard from a REAL model run, committed next to the lock it
 * was measured with. CI cannot run a 7B model, so it cannot produce that evidence itself; it can only
 * refuse a change that arrives without it, or with evidence of a regression.
 */
export async function checkGate(input: GateInput): Promise<GateResult> {
  const errors: string[] = [];
  const notes: string[] = [];
  const hash = lockHash(input.lock);
  const current = await input.baseline(hash);

  if (!current) {
    errors.push(
      `no baseline for model-lock ${hash}: run "pnpm eval --provider ollama --write-baseline" on a machine with the locked models and commit evals/baselines/${hash}.json`,
    );
    return { ok: false, errors, notes };
  }
  if (current.lockHash !== hash) {
    errors.push(
      `evals/baselines/${hash}.json says it was measured with lock ${current.lockHash ?? '(none)'}`,
    );
  }
  if (current.provisional) {
    notes.push(
      `baseline ${hash} is provisional (provider ${current.provider}): no real model has been measured yet. Replace it with a real run before the next model change.`,
    );
  }

  const baseHash = input.baseLock ? lockHash(input.baseLock) : undefined;
  if (!input.baseLock || baseHash === hash) {
    notes.push(
      input.baseLock ? `model-lock unchanged (${hash})` : `no earlier model-lock to compare with`,
    );
    return { ok: errors.length === 0, errors, notes };
  }

  // The lock changed: the new baseline must be real, and must not be worse than the old one.
  notes.push(`model-lock changed ${baseHash} -> ${hash}`);
  if (current.provisional || current.provider === 'fake') {
    errors.push(
      `the baseline for the new lock ${hash} is provisional or from the fake provider: a model change needs a real-model run`,
    );
  }
  const previous = await input.baseline(baseHash ?? '');
  if (!previous) {
    errors.push(
      `no baseline for the previous lock ${baseHash}: nothing to compare the change with (keep old baselines in the repository)`,
    );
  } else if (previous.provisional || previous.provider === 'fake') {
    errors.push(
      `the previous baseline ${baseHash} is provisional (it came from the fake provider): replace it with a real run before changing the model, so the change has something real to be compared with`,
    );
  } else {
    for (const before of previous.suites) {
      const after = current.suites.find((s) => s.name === before.name);
      if (!after) {
        errors.push(`suite ${before.name} is missing from the new baseline`);
      } else if (after.passRate < before.passRate - input.tolerance) {
        errors.push(
          `suite ${before.name} regressed: ${pct(before.passRate)} -> ${pct(after.passRate)} (tolerance ${pct(input.tolerance)})`,
        );
      }
    }
  }
  return { ok: errors.length === 0, errors, notes };
}

/** Read what the gate needs from a checkout, and ask git for the lock on the base ref. */
export async function gateInputFromRepo(options: {
  root: string;
  baseLockText: string | undefined;
}): Promise<GateInput> {
  const lock = parseLock(await readFile(join(options.root, 'evals/model-lock.json'), 'utf8'));
  const config = GateConfigSchema.parse(
    JSON.parse(await readFile(join(options.root, 'evals/gate.json'), 'utf8')),
  );
  return {
    lock,
    baseLock: options.baseLockText
      ? parseLock(options.baseLockText, 'base model-lock.json')
      : undefined,
    tolerance: config.tolerance,
    baseline: async (hash) => {
      try {
        const text = await readFile(join(options.root, 'evals/baselines', `${hash}.json`), 'utf8');
        return ScorecardSchema.parse(JSON.parse(text));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw err;
      }
    },
  };
}
