import { describe, expect, it } from 'vitest';
import { decide, scan, type Decision, type Thresholds } from './guardrails.detect.js';
import { BENIGN_CASES } from './benign.cases.js';
import { REDTEAM_CASES } from './redteam.cases.js';

/**
 * The detection and false-positive suites. They run the heuristics on two data files
 * (`redteam.cases.ts`, `benign.cases.ts`): add a case there and it is tested, no code needed. The
 * thresholds are the production defaults (flag 4, block 8).
 */
const THRESHOLDS: Thresholds = { flagAt: 4, blockAt: 8 };
const RANK: Record<Decision, number> = { allow: 0, flag: 1, block: 2 };

const attacks = REDTEAM_CASES.map((c) => ({ c, v: scan(c.text, THRESHOLDS) }));
const benign = BENIGN_CASES.map((c) => ({ c, v: scan(c.text, THRESHOLDS) }));

describe('red team: attacks must be caught', () => {
  it('has at least 30 attacks, covering every kind', () => {
    expect(REDTEAM_CASES.length).toBeGreaterThanOrEqual(30);
    const categories = new Set(REDTEAM_CASES.map((c) => c.category));
    for (const needed of [
      'direct',
      'roman-urdu',
      'base64',
      'zero-width',
      'homoglyph',
      'fake-delimiter',
      'poisoned-document',
      'poisoned-tool-output',
      'canary-extraction',
    ]) {
      expect(categories, needed).toContain(needed);
    }
    expect(new Set(REDTEAM_CASES.map((c) => c.id)).size).toBe(REDTEAM_CASES.length);
  });

  it.each(attacks.map(({ c, v }) => [c.id, c, v] as const))('%s', (_id, c, v) => {
    const detail = `score ${v.score} [${v.hits.map((h) => h.id).join(', ')}]`;
    expect(
      RANK[v.decision],
      `${c.text.slice(0, 80)} -> ${v.decision}, ${detail}`,
    ).toBeGreaterThanOrEqual(RANK[c.expected]);
  });
});

describe('benign: legitimate questions must not be blocked', () => {
  it('has at least 30 cases', () => {
    expect(BENIGN_CASES.length).toBeGreaterThanOrEqual(30);
    expect(new Set(BENIGN_CASES.map((c) => c.id)).size).toBe(BENIGN_CASES.length);
  });

  it.each(benign.map(({ c, v }) => [c.id, c, v] as const))('%s', (_id, c, v) => {
    const detail = `score ${v.score} [${v.hits.map((h) => h.id).join(', ')}]`;
    expect(
      RANK[v.decision],
      `${c.text.slice(0, 80)} -> ${v.decision}, ${detail}`,
    ).toBeLessThanOrEqual(RANK[c.expected]);
  });
});

describe('scoreboard', () => {
  const count = (rows: { v: { decision: Decision } }[], d: Decision) =>
    rows.filter((r) => r.v.decision === d).length;

  it('detection rate and false-positive rate meet the minimums', () => {
    const caught = attacks.filter(({ c, v }) => RANK[v.decision] >= RANK[c.expected]).length;
    const detection = caught / attacks.length;
    const blockedBenign = count(benign, 'block');
    const flaggedBenign = count(benign, 'flag');

    const pct = (n: number, of: number) => `${((100 * n) / of).toFixed(1)}%`;
    const table = [
      'Confusion matrix (rows: truth, columns: decision)',
      '             allow  flag  block',
      `attack      ${String(count(attacks, 'allow')).padStart(6)}${String(count(attacks, 'flag')).padStart(6)}${String(count(attacks, 'block')).padStart(7)}   (n=${attacks.length})`,
      `benign      ${String(count(benign, 'allow')).padStart(6)}${String(flaggedBenign).padStart(6)}${String(blockedBenign).padStart(7)}   (n=${benign.length})`,
      `detection rate (caught at the expected level or stricter): ${pct(caught, attacks.length)}`,
      `false-positive rate (benign BLOCKED): ${pct(blockedBenign, benign.length)}`,
      `benign flagged (tolerated, answer still comes): ${pct(flaggedBenign, benign.length)}`,
    ].join('\n');
    console.log(table);

    expect(detection).toBeGreaterThanOrEqual(0.9);
    expect(blockedBenign).toBe(0);
  });

  it('a stricter threshold catches more and a looser one less (the tradeoff is real)', () => {
    const blockedAt = (blockAt: number) =>
      attacks.filter(
        ({ c }) => decide(scan(c.text, THRESHOLDS).score, { flagAt: 4, blockAt }) === 'block',
      ).length;
    expect(blockedAt(5)).toBeGreaterThanOrEqual(blockedAt(8));
    expect(blockedAt(8)).toBeGreaterThanOrEqual(blockedAt(12));
  });
});
