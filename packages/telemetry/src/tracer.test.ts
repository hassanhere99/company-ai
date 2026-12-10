import { describe, expect, it } from 'vitest';
import { createSdkTracer, noopTracer, withSpan } from './index.js';
import { createInMemoryTelemetry } from './testkit.js';

describe('tracer', () => {
  it('links child spans to their parent, in one trace', () => {
    const t = createInMemoryTelemetry();
    const tracer = t.tracerFor('api');
    const root = tracer.startSpan('root', {
      kind: 'server',
      attributes: { a: 1, skipped: undefined },
    });
    const child = root.child('child', { b: 'x' });
    child.end();
    root.end();
    const [r, c] = t.spans();
    expect(c?.parentSpanId).toBe(r?.spanId);
    expect(c?.traceId).toBe(r?.traceId);
    expect(r?.attributes).toEqual({ a: 1 });
    expect(root.traceId).toBe(r?.traceId);
  });

  it('carries the trace to another service through traceparent', () => {
    const t = createInMemoryTelemetry();
    const api = t.tracerFor('api');
    const mcp = t.tracerFor('mcp');
    const call = api.startSpan('call');
    const headers = call.propagationHeaders();
    expect(headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
    const server = mcp.startSpan('server', { parent: mcp.extract(headers) });
    server.end();
    call.end();
    const [c, s] = t.spans();
    expect(s?.traceId).toBe(c?.traceId);
    expect(s?.parentSpanId).toBe(c?.spanId);
    expect(s?.service).toBe('mcp');
  });

  it('starts a new trace for a missing or malformed traceparent', () => {
    const t = createInMemoryTelemetry();
    const tracer = t.tracerFor('mcp');
    expect(tracer.extract({})).toBeUndefined();
    expect(tracer.extract({ traceparent: 'garbage' })).toBeUndefined();
    const span = tracer.startSpan('s', { parent: tracer.extract({ traceparent: 'garbage' }) });
    span.end();
    expect(t.spans()[0]?.parentSpanId).toBeUndefined();
  });

  it('keeps only the error type when a span fails, never the message', async () => {
    const t = createInMemoryTelemetry();
    const root = t.tracerFor('api').startSpan('root');
    await expect(
      withSpan(root, 'step', undefined, () => {
        throw new TypeError('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2');
      }),
    ).rejects.toThrow(TypeError);
    root.end();
    const step = t.byName('step')[0];
    expect(step?.status).toBe('error');
    expect(step?.attributes['error.type']).toBe('TypeError');
    expect(JSON.stringify(t.spans())).not.toContain('hunter2');
  });

  it('records content only when the tracer allows it', () => {
    const t = createInMemoryTelemetry();
    const quiet = t.tracerFor('quiet').startSpan('q');
    quiet.setContent({ text: 'hello' });
    quiet.end();
    const loud = t.tracerFor('loud', { captureContent: true }).startSpan('l');
    loud.setContent({ text: 'hello' });
    loud.end();
    expect(t.byName('q')[0]?.attributes).toEqual({});
    expect(t.byName('l')[0]?.attributes).toEqual({ text: 'hello' });
  });

  it('refuses content capture in production', () => {
    expect(() =>
      createSdkTracer({
        serviceName: 'x',
        exporter: createInMemoryTelemetryExporter(),
        captureContent: true,
        production: true,
      }),
    ).toThrow(/production/);
  });

  it('cuts very long attribute strings', () => {
    const t = createInMemoryTelemetry();
    const s = t.tracerFor('api').startSpan('s', { attributes: { big: 'x'.repeat(10_000) } });
    s.end();
    expect(String(t.spans()[0]?.attributes.big).length).toBe(2000);
  });

  it('the no-op tracer does nothing and has no trace id', () => {
    const span = noopTracer.startSpan('x');
    span.setAttributes({ a: 1 });
    expect(span.child('y').traceId).toBeUndefined();
    expect(span.propagationHeaders()).toEqual({});
    expect(
      noopTracer.extract({
        traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      }),
    ).toBeUndefined();
  });
});

function createInMemoryTelemetryExporter() {
  // Any exporter will do: construction fails before it is used.
  return { export: () => undefined, shutdown: () => Promise.resolve() } as never;
}
