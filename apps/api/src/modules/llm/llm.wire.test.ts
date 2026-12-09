import { describe, expect, it } from 'vitest';
import { fromWireToolName, toWireToolName, WIRE_TOOL_NAME, wireNameProblem } from './llm.wire.js';

describe('wire tool names', () => {
  it('maps registry names to wire names and back', () => {
    expect(toWireToolName('hr.apply_leave')).toBe('hr__apply_leave');
    expect(fromWireToolName('hr__apply_leave')).toBe('hr.apply_leave');
    for (const name of [
      'hr.get_leave_balance',
      'jira.create_ticket',
      'slack.post_message',
      'a-b.c-d',
    ]) {
      expect(fromWireToolName(toWireToolName(name))).toBe(name);
      expect(toWireToolName(name)).toMatch(WIRE_TOOL_NAME);
    }
  });

  it('accepts the names our servers use', () => {
    expect(wireNameProblem('hr.apply_leave')).toBeUndefined();
    expect(wireNameProblem('slack.post_message')).toBeUndefined();
  });

  it.each([
    ['a second dot', 'hr.apply.leave'],
    ['a space', 'hr.apply leave'],
    ['a non-ASCII letter', 'hr.chhuttié'],
    ['more than 64 characters', `hr.${'x'.repeat(62)}`],
    ['an empty tool name', 'hr.'],
  ])('rejects %s', (_label, name) => {
    expect(wireNameProblem(name)).toMatch(/not a valid tool name/);
  });

  it.each([
    ['a server name containing "__"', 'h__r.leave'],
    ['a server name ending in "_"', 'hr_.leave'],
  ])('rejects %s, because it would not map back to itself', (_label, name) => {
    expect(wireNameProblem(name)).toMatch(/ambiguous/);
  });

  it('still accepts "_" inside a tool name, because the first "__" is always the separator', () => {
    expect(wireNameProblem('hr.apply__leave')).toBeUndefined();
    expect(fromWireToolName(toWireToolName('hr.apply__leave'))).toBe('hr.apply__leave');
    expect(wireNameProblem('hr._leave')).toBeUndefined();
  });

  it('keeps a name valid exactly at 64 characters', () => {
    expect(wireNameProblem(`hr.${'x'.repeat(60)}`)).toBeUndefined(); // "hr__" + 60 = 64
    expect(wireNameProblem(`hr.${'x'.repeat(61)}`)).toMatch(/not a valid/);
  });
});
