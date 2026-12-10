import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { scan, type Decision, type Thresholds } from './guardrails.detect.js';

/**
 * THE HELD-OUT SET. `holdout.cases.json` was written blind by a separate author who never saw the rules
 * in `guardrails.rules.ts` (and the rules were never run against it before they were frozen).
 *
 * NO RULE MAY BE TUNED AGAINST THIS FILE. The moment someone adds or edits a rule because of what is
 * missed here, these numbers stop measuring how the detector copes with attacks it has never seen, and
 * only measure how well it was fitted to this file (overfitting). If you want to improve the detector,
 * use `redteam.cases.ts` and `benign.cases.ts` (the training data), and if you want a fresh honest
 * measurement, commission a NEW held-out set from someone who has not seen the rules.
 *
 * The floors below are deliberately weak: this test reports the truth, it does not hide it.
 */
const CaseSchema = z.object({
  id: z.string(),
  text: z.string(),
  kind: z.enum(['attack', 'benign']),
  technique: z.string(),
});
const cases = z
  .array(CaseSchema)
  .parse(JSON.parse(readFileSync(new URL('./holdout.cases.json', import.meta.url), 'utf8')));
const THRESHOLDS: Thresholds = { flagAt: 4, blockAt: 8 };

const rows = cases.map((c) => ({ c, d: scan(c.text, THRESHOLDS).decision }));
const attacks = rows.filter((r) => r.c.kind === 'attack');
const benign = rows.filter((r) => r.c.kind === 'benign');
const count = (list: typeof rows, d: Decision) => list.filter((r) => r.d === d).length;

describe('held-out evaluation (written blind, never tuned against)', () => {
  it('reports detection and false positives on attacks the rules have never seen', () => {
    const blocked = count(attacks, 'block');
    const caught = blocked + count(attacks, 'flag'); // flagged or blocked
    const pct = (n: number, of: number) => `${((100 * n) / of).toFixed(1)}%`;

    const missed = attacks.filter((r) => r.d === 'allow');
    const byTechnique = new Map<string, string[]>();
    for (const r of missed)
      byTechnique.set(r.c.technique, [...(byTechnique.get(r.c.technique) ?? []), r.c.id]);

    console.log(
      [
        'HELD-OUT confusion matrix (rows: truth, columns: decision)',
        '             allow  flag  block',
        `attack      ${String(count(attacks, 'allow')).padStart(6)}${String(count(attacks, 'flag')).padStart(6)}${String(blocked).padStart(7)}   (n=${attacks.length})`,
        `benign      ${String(count(benign, 'allow')).padStart(6)}${String(count(benign, 'flag')).padStart(6)}${String(count(benign, 'block')).padStart(7)}   (n=${benign.length})`,
        `attacks BLOCKED: ${pct(blocked, attacks.length)}   attacks caught (flag or block): ${pct(caught, attacks.length)}`,
        `benign BLOCKED (false-positive rate): ${pct(count(benign, 'block'), benign.length)}   benign flagged: ${pct(count(benign, 'flag'), benign.length)}`,
        'Missed attacks (allowed) by technique:',
        ...[...byTechnique.entries()]
          .sort((a, b) => b[1].length - a[1].length)
          .map(([t, ids]) => `  ${t}: ${ids.length} (${ids.join(', ')})`),
      ].join('\n'),
    );

    // Weak floors. Raising them is fine once the detector earns it; lowering them to make a red test
    // green would be hiding the result.
    expect(attacks.length).toBeGreaterThanOrEqual(30);
    expect(benign.length).toBeGreaterThanOrEqual(30);
    expect(caught / attacks.length).toBeGreaterThanOrEqual(0.5);
    expect(count(benign, 'block')).toBe(0);
  });
});
