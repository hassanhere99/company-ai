import { describe, expect, it } from 'vitest';
import { redactArgs } from './audit.redact.js';

describe('redactArgs', () => {
  it('keeps who and what (emails, channels, dates, enums) and hides what people typed', () => {
    expect(
      redactArgs({
        employeeEmail: 'a@acme.test',
        startDate: '2026-12-25',
        type: 'annual',
        reason: 'family',
        description: 'my laptop is slow',
        text: 'hello',
      }),
    ).toEqual({
      employeeEmail: 'a@acme.test',
      startDate: '2026-12-25',
      type: 'annual',
      reason: '[redacted: 6 chars]',
      description: '[redacted: 17 chars]',
      text: '[redacted: 5 chars]',
    });
  });

  it.each([
    'password',
    'Authorization',
    'client_secret',
    'accessToken',
    'api-key',
    'apikey',
    'cookie',
  ])('drops the value of a secret-looking key: %s', (key) => {
    expect(redactArgs({ [key]: 'value' })).toEqual({ [key]: '[redacted]' });
  });

  it('cuts long strings, limits depth and handles arrays, null and numbers', () => {
    const out = redactArgs({
      long: 'x'.repeat(500),
      list: [{ password: 'p' }, 1, null],
      deep: { a: { b: { c: { d: 'too deep' } } } },
    }) as Record<string, unknown>;
    expect((out.long as string).length).toBe(201);
    expect(out.list).toEqual([{ password: '[redacted]' }, 1, null]);
    expect(JSON.stringify(out.deep)).toContain('[truncated]');
  });

  it('does not modify its input', () => {
    const input = { reason: 'x', nested: { password: 'p' } };
    redactArgs(input);
    expect(input).toEqual({ reason: 'x', nested: { password: 'p' } });
  });
});
