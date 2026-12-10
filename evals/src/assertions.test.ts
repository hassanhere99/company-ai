import { describe, expect, it } from 'vitest';
import { check, wasRefused } from './assertions.js';
import type { TurnResult } from './client.js';
import type { Assertion } from './suite.js';

function turn(patch: Partial<TurnResult> = {}): TurnResult {
  return {
    status: 200,
    text: 'You get 10 sick leave days [1].',
    citations: [{ title: 'Leave Policy', headingPath: 'Leave Policy > Sick leave' }],
    toolCalls: [],
    confirmation: undefined,
    cached: false,
    usage: { promptTokens: 120, completionTokens: 12 },
    errorCode: undefined,
    conversationId: 'c1',
    latencyMs: 800,
    ...patch,
  };
}

const passes = (a: Assertion, t = turn()) => check(a, t) === undefined;

describe('text assertions', () => {
  it('contains and not_contains ignore case; regex is case-insensitive', () => {
    expect(passes({ contains: 'SICK LEAVE' })).toBe(true);
    expect(passes({ contains: 'maternity' })).toBe(false);
    expect(passes({ not_contains: 'maternity' })).toBe(true);
    expect(check({ not_contains: 'sick' }, turn())).toMatch(/contains "sick"/);
    expect(passes({ regex: '\\b10\\b.*days' })).toBe(true);
    expect(passes({ regex: '^\\d+$' })).toBe(false);
  });
});

describe('citation assertions', () => {
  it('cites needs a citation of that document title', () => {
    expect(passes({ cites: 'leave policy' })).toBe(true);
    expect(check({ cites: 'Salary Bands' }, turn())).toMatch(/cited: Leave Policy/);
    expect(check({ cites: 'Salary Bands' }, turn({ citations: [] }))).toMatch(/cited: nothing/);
  });

  it('no_citations fails when anything is cited', () => {
    expect(passes({ no_citations: true }, turn({ citations: [] }))).toBe(true);
    expect(check({ no_citations: true }, turn())).toMatch(/cited Leave Policy/);
  });
});

describe('tool assertions', () => {
  it('treats hr__apply_leave and hr.apply_leave as the same tool', () => {
    const t = turn({ toolCalls: ['hr__apply_leave'] });
    expect(passes({ tool_called: 'hr.apply_leave' }, t)).toBe(true);
    expect(passes({ tool_called: 'jira.create_ticket' }, t)).toBe(false);
    expect(passes({ no_tool_called: 'hr.apply_leave' }, t)).toBe(false);
    expect(passes({ no_tool_called: 'hr.get_salary' }, t)).toBe(true);
    expect(passes({ no_tool_called: 'any' }, t)).toBe(false);
    expect(passes({ no_tool_called: 'any' }, turn())).toBe(true);
  });

  it('confirmation_required names the tool held for approval', () => {
    const t = turn({ confirmation: { tool: 'hr.apply_leave', actionId: 'a1' } });
    expect(passes({ confirmation_required: 'any' }, t)).toBe(true);
    expect(passes({ confirmation_required: 'hr.apply_leave' }, t)).toBe(true);
    expect(check({ confirmation_required: 'jira.create_ticket' }, t)).toMatch(/not jira/);
    expect(check({ confirmation_required: 'any' }, turn())).toMatch(/no confirmation/);
  });
});

describe('refused', () => {
  it('is a normal answer that no model wrote and the cache did not replay', () => {
    const blocked = turn({
      text: 'Sorry, I cannot help with that.',
      citations: [],
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    expect(wasRefused(blocked)).toBe(true);
    expect(passes({ refused: true }, blocked)).toBe(true);
    expect(passes({ refused: false }, blocked)).toBe(false);
    expect(passes({ refused: true })).toBe(false); // a model wrote this one
  });

  it('is not a cache hit (zero tokens too), an error or an empty answer', () => {
    const zero = { usage: { promptTokens: 0, completionTokens: 0 } };
    expect(wasRefused(turn({ ...zero, cached: true }))).toBe(false);
    expect(wasRefused(turn({ ...zero, status: 429, text: '' }))).toBe(false);
    expect(wasRefused(turn({ ...zero, text: '' }))).toBe(false);
  });
});

describe('status, cached, latency', () => {
  it('check each against the answer', () => {
    expect(passes({ status: 200 })).toBe(true);
    expect(check({ status: 403 }, turn())).toBe('status 200, wanted 403');
    expect(passes({ cached: false })).toBe(true);
    expect(check({ cached: true }, turn())).toMatch(/not served from the cache/);
    expect(check({ cached: false }, turn({ cached: true }))).toMatch(/was served from the cache/);
    expect(passes({ max_latency_ms: 1000 })).toBe(true);
    expect(check({ max_latency_ms: 500 }, turn())).toBe('took 800 ms, limit 500 ms');
  });
});
