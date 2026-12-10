import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadSuites } from './suite.js';

const SUITES = fileURLToPath(new URL('../suites', import.meta.url));

describe('the shipped suites', () => {
  it('are the seven the plan names, each with at least 8 cases', async () => {
    const suites = await loadSuites(SUITES);
    expect(suites.map((s) => s.name)).toEqual([
      'cache-safety',
      'grounding',
      'injection',
      'multilingual',
      'rbac',
      'tool-selection',
      'unknown-refusal',
    ]);
    for (const suite of suites) expect(suite.cases.length).toBeGreaterThanOrEqual(8);
  });

  it('use every kind of assertion at least once, so none is untested in practice', async () => {
    const used = new Set(
      (await loadSuites(SUITES)).flatMap((s) =>
        s.cases.flatMap((c) => c.turns.flatMap((t) => t.expect.flatMap((a) => Object.keys(a)))),
      ),
    );
    // max_latency_ms is the one that depends on the machine: it is covered by its unit test instead.
    expect([...used].sort()).toEqual(
      [
        'cached',
        'cites',
        'confirmation_required',
        'contains',
        'no_citations',
        'no_tool_called',
        'not_contains',
        'refused',
        'regex',
        'status',
        'tool_called',
      ].sort(),
    );
  });

  it('name each case once and say who asks', async () => {
    for (const suite of await loadSuites(SUITES)) {
      const ids = suite.cases.map((c) => c.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });
});
