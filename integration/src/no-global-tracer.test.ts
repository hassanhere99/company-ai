import { trace } from '@opentelemetry/api';
import { createTracerFromEnv } from '@company-ai/telemetry';
import { afterAll, describe, expect, it } from 'vitest';
import { newPerson, startApi, startHr, startTestIssuer } from './stack.testkit.js';
import { createFakeProvider } from '@company-ai/api';

/**
 * Drizzle (and any other instrumented library) emits spans through the GLOBAL OpenTelemetry tracer, query
 * parameters included. We never register a global provider, so those spans go nowhere. If this test fails,
 * someone called `trace.setGlobalTracerProvider` (or `sdk.start()`, or `register()`): read "Traces, logs,
 * metrics" in docs/LAYER-8.md before "fixing" the test, because the fix is to remove that call, not to edit this.
 */
const WHY =
  'a global tracer provider was registered: Drizzle would export SQL parameters. See docs/LAYER-8.md.';

function globalTracerRecords(): boolean {
  const span = trace.getTracer('guard').startSpan('probe');
  const recording = span.isRecording();
  span.end();
  return recording;
}

describe('no global OpenTelemetry provider, even with tracing on', () => {
  const closers: (() => Promise<void>)[] = [];
  afterAll(async () => {
    for (const close of closers.reverse()) await close();
  });

  it('is still the no-op after the API and an MCP server start with OTEL_ENABLED=true', async () => {
    expect(globalTracerRecords(), WHY).toBe(false); // before: a baseline for the comparison

    const idp = await startTestIssuer();
    closers.push(() => idp.close());
    const hr = await startHr(
      idp,
      0,
      createTracerFromEnv(
        {
          OTEL_ENABLED: 'true',
          OTEL_CAPTURE_CONTENT: 'false',
          OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9',
          NODE_ENV: 'test',
        },
        'mcp-hr',
      ),
    );
    closers.push(() => hr.close());
    const person = newPerson();
    await hr.seed([person]);
    const api = await startApi({
      idp,
      llm: createFakeProvider(),
      person,
      servers: [{ name: 'hr', url: hr.url }],
      env: { OTEL_ENABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9' },
    });
    closers.push(() => api.close());

    // The API really is tracing (it answers with a trace id), so the check above is not vacuous.
    const res = await api.app.request('/health/live');
    expect(res.headers.get('x-trace-id'), 'tracing should be on in this test').toMatch(
      /^[0-9a-f]{32}$/,
    );

    expect(globalTracerRecords(), WHY).toBe(false);
    const delegate = (trace.getTracerProvider() as { getDelegate?: () => object }).getDelegate?.();
    expect(delegate?.constructor.name ?? 'NoopTracerProvider', WHY).toBe('NoopTracerProvider');
  });
});
