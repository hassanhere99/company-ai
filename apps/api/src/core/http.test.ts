import { ApiErrorSchema } from '@company-ai/contracts';
import { describe, expect, it } from 'vitest';
import { AppError } from './errors.js';
import { createHttpApp } from './http.js';
import { createLogger } from './logger.js';

const app = createHttpApp(createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' }));
app.get('/forbidden', () => {
  throw AppError.forbidden();
});
app.get('/slow-down', () => {
  throw AppError.tooManyRequests('rate_limited', 'Too many requests', 7.2);
});
app.get('/crash', () => {
  throw new Error('secret detail');
});

describe('createHttpApp', () => {
  it('echoes a provided request id and puts it in error bodies', async () => {
    const res = await app.request('/forbidden', { headers: { 'x-request-id': 'abc' } });
    expect(res.status).toBe(403);
    expect(res.headers.get('x-request-id')).toBe('abc');
    expect(ApiErrorSchema.parse(await res.json()).error.requestId).toBe('abc');
  });

  it('sends the headers an AppError carries: a 429 says when to come back', async () => {
    const res = await app.request('/slow-down');
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('8'); // rounded up to whole seconds
    const error = ApiErrorSchema.parse(await res.json()).error;
    expect(error).toMatchObject({ code: 'rate_limited', details: { retryAfterSeconds: 8 } });
  });

  it('returns a generic 500 for unexpected errors', async () => {
    const res = await app.request('/crash');
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('secret detail');
  });

  it('returns a JSON 404 for unknown routes', async () => {
    const res = await app.request('/nope');
    expect(res.status).toBe(404);
    expect(ApiErrorSchema.parse(await res.json()).error.code).toBe('not_found');
  });
});
