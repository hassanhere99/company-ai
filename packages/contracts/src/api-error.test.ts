import { describe, expect, it } from 'vitest';
import { ApiErrorSchema } from './index.js';

describe('ApiErrorSchema', () => {
  it('accepts a well-formed error body', () => {
    const body = { error: { code: 'not_found', message: 'nope', requestId: 'r1' } };
    expect(ApiErrorSchema.parse(body)).toEqual(body);
  });

  it('rejects a body without a code', () => {
    expect(ApiErrorSchema.safeParse({ error: { message: 'x' } }).success).toBe(false);
  });
});
