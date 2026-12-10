import { z } from 'zod';

const FailureSchema = z.object({
  caseId: z.string(),
  /** 1-based turn of the case that failed. */
  turn: z.number().int().positive(),
  reasons: z.array(z.string()).min(1),
});
export type Failure = z.infer<typeof FailureSchema>;

const SuiteScoreSchema = z.object({
  name: z.string(),
  total: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  /** 0 to 1. */
  passRate: z.number().min(0).max(1),
  failures: z.array(FailureSchema),
});
export type SuiteScore = z.infer<typeof SuiteScoreSchema>;

/**
 * The result of one run. `provider` says what answered: `fake` (a scripted model: it checks the
 * pipeline, not any model) or `ollama` (a real model: the only run that measures quality).
 */
export const ScorecardSchema = z.object({
  schema: z.literal(1),
  provider: z.string(),
  /** Which scripted behaviour the fake used (`good`, `worse`). Absent for a real model. */
  profile: z.string().optional(),
  createdAt: z.string(),
  /** Hash of `evals/model-lock.json` at the time of the run. */
  lockHash: z.string().optional(),
  /**
   * A baseline that no real model produced. The model-change gate accepts it for the lock it was written
   * for, but demands a real run before the next model change.
   */
  provisional: z.boolean().optional(),
  /** Settings that differed from evals/model-lock.json in this run. A run with any is never a baseline. */
  overrides: z.record(z.string(), z.string()).optional(),
  suites: z.array(SuiteScoreSchema),
  overall: z.object({
    total: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    passRate: z.number().min(0).max(1),
  }),
  /** Only with `--judge`: advisory, never part of a gate. */
  judge: z
    .object({
      model: z.string(),
      judged: z.number().int().nonnegative(),
      supported: z.number().int().nonnegative(),
      unsupported: z.array(z.object({ caseId: z.string(), reason: z.string() })),
    })
    .optional(),
});
export type Scorecard = z.infer<typeof ScorecardSchema>;

const round = (n: number) => Math.round(n * 1000) / 1000;
export const rate = (passed: number, total: number) => (total === 0 ? 1 : round(passed / total));

export function buildScorecard(input: {
  provider: string;
  profile?: string | undefined;
  lockHash?: string | undefined;
  suites: SuiteScore[];
  now?: Date;
}): Scorecard {
  const total = input.suites.reduce((n, s) => n + s.total, 0);
  const passed = input.suites.reduce((n, s) => n + s.passed, 0);
  return {
    schema: 1,
    provider: input.provider,
    ...(input.profile ? { profile: input.profile } : {}),
    createdAt: (input.now ?? new Date()).toISOString(),
    ...(input.lockHash ? { lockHash: input.lockHash } : {}),
    suites: input.suites,
    overall: { total, passed, passRate: rate(passed, total) },
  };
}

/** The readable table, then each failure with its reasons. */
export function renderTable(card: Scorecard): string {
  const rows = [...card.suites.map((s) => [s.name, `${s.passed}/${s.total}`, pct(s.passRate)])];
  rows.push(['ALL', `${card.overall.passed}/${card.overall.total}`, pct(card.overall.passRate)]);
  const width = Math.max(5, ...rows.map((r) => (r[0] ?? '').length));
  const line = (r: string[]) =>
    `${(r[0] ?? '').padEnd(width)}  ${(r[1] ?? '').padStart(7)}  ${(r[2] ?? '').padStart(6)}`;
  const out = [
    `provider: ${card.provider}${card.profile ? ` (${card.profile})` : ''}${card.provisional ? ' [provisional]' : ''}`,
    line(['suite', 'passed', 'rate']),
    ...rows.map(line),
  ];
  for (const suite of card.suites) {
    for (const f of suite.failures) {
      out.push(`FAIL ${suite.name}/${f.caseId} (turn ${f.turn}): ${f.reasons.join('; ')}`);
    }
  }
  return out.join('\n');
}

const pct = (r: number) => `${(r * 100).toFixed(1)}%`;
