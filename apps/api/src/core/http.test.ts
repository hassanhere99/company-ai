import { ApiErrorSchema } from '@company-ai/contracts';
import { describe, expect, it } from 'vitest';
import { AppError } from './errors.js';
import { createHttpApp } from './http.js';
import { createLogger } from './logger.js';
import { createInMemoryTelemetry } from '@company-ai/telemetry/testkit';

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

describe('createHttpApp: tracing', () => {
  const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });

  it('has no X-Trace-Id while tracing is off', async () => {
    const res = await app.request('/forbidden');
    expect(res.headers.get('x-trace-id')).toBeNull();
  });

  it('opens a root span per request and returns its trace id, also on an error response', async () => {
    const telemetry = createInMemoryTelemetry();
    const traced = createHttpApp(logger, telemetry.tracerFor('api'));
    traced.get('/ok', (c) => c.text('ok'));
    traced.get('/boom', () => {
      throw new Error('driver says: password=hunter2');
    });

    const ok = await traced.request('/ok?secret=1');
    const boom = await traced.request('/boom');
    expect(boom.status).toBe(500);

    const [first, second] = telemetry.byName('HTTP request');
    expect(ok.headers.get('x-trace-id')).toBe(first?.traceId);
    expect(boom.headers.get('x-trace-id')).toBe(second?.traceId);
    expect(first?.traceId).not.toBe(second?.traceId);
    expect(first?.attributes).toMatchObject({
      'http.request.method': 'GET',
      'url.path': '/ok', // the query string is never recorded
      'http.route': '/ok',
      'http.response.status_code': 200,
    });
    expect(second?.status).toBe('error');
    expect(JSON.stringify(telemetry.spans())).not.toContain('hunter2');
  });

  it('does not take its trace id from a traceparent the client sent', async () => {
    const telemetry = createInMemoryTelemetry();
    const traced = createHttpApp(logger, telemetry.tracerFor('api'));
    traced.get('/ok', (c) => c.text('ok'));
    const forged = '0af7651916cd43dd8448eb211c80319c';
    const res = await traced.request('/ok', {
      headers: { traceparent: `00-${forged}-b7ad6b7169203331-01` },
    });
    expect(res.headers.get('x-trace-id')).not.toBe(forged);
  });

  it('keeps the span open until a streaming handler ends it', async () => {
    const telemetry = createInMemoryTelemetry();
    const traced = createHttpApp(logger, telemetry.tracerFor('api'));
    let end: () => void = () => undefined;
    traced.get('/stream', (c) => {
      c.set('deferSpanEnd', true);
      end = c.get('endSpan');
      return c.text('streaming');
    });
    await traced.request('/stream');
    expect(telemetry.byName('HTTP request')).toHaveLength(0);
    end();
    end(); // ending twice is harmless
    expect(telemetry.byName('HTTP request')).toHaveLength(1);
  });
});
