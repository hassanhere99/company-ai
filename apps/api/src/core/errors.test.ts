import { ApiErrorSchema } from '@company-ai/contracts';
import { describe, expect, it } from 'vitest';
import { AppError, toErrorResponse } from './errors.js';

describe('toErrorResponse', () => {
  it('maps an AppError to its status and the ApiError contract', () => {
    const { status, body } = toErrorResponse(AppError.forbidden('no salary for you'), 'req-1');
    expect(status).toBe(403);
    expect(ApiErrorSchema.parse(body).error).toMatchObject({
      code: 'forbidden',
      message: 'no salary for you',
      requestId: 'req-1',
    });
  });

  it('hides the message of unexpected errors', () => {
    const { status, body } = toErrorResponse(new Error('db password is hunter2'));
    expect(status).toBe(500);
    expect(body.error.message).toBe('Internal server error');
  });
});
