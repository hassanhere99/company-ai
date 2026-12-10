import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createTracerFromEnv, telemetryProblems } from './index.js';

const base = {
  NODE_ENV: 'development' as const,
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
  OTEL_CAPTURE_CONTENT: 'false' as const,
};

describe('telemetry config', () => {
  it('is off when OTEL_ENABLED=false and, unless set, under NODE_ENV=test', () => {
    expect(createTracerFromEnv({ ...base, OTEL_ENABLED: 'false' }, 'x').enabled).toBe(false);
    expect(createTracerFromEnv({ ...base, NODE_ENV: 'test' }, 'x').enabled).toBe(false);
  });

  it('is on by default outside tests', async () => {
    const tracer = createTracerFromEnv(base, 'x');
    expect(tracer.enabled).toBe(true);
    await tracer.shutdown().catch(() => undefined);
  });

  it('reports content capture in production as a problem', () => {
    expect(
      telemetryProblems({ ...base, NODE_ENV: 'production', OTEL_CAPTURE_CONTENT: 'true' }),
    ).toHaveLength(1);
    expect(telemetryProblems({ ...base, OTEL_CAPTURE_CONTENT: 'true' })).toHaveLength(0);
  });
});

describe('OTLP/HTTP export', () => {
  it('posts spans to <endpoint>/v1/traces when the tracer is shut down', async () => {
    const received: { url: string | undefined; type: string | undefined; bytes: number }[] = [];
    const collector = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received.push({
          url: req.url,
          type: req.headers['content-type'],
          bytes: Buffer.concat(chunks).length,
        });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      });
    });
    await new Promise<void>((r) => collector.listen(0, '127.0.0.1', r));
    const port = (collector.address() as AddressInfo).port;
    try {
      const tracer = createTracerFromEnv(
        { ...base, OTEL_ENABLED: 'true', OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${port}/` },
        'export-test',
      );
      tracer.startSpan('exported').end();
      await tracer.shutdown();
      expect(received).toHaveLength(1);
      expect(received[0]?.url).toBe('/v1/traces');
      expect(received[0]?.bytes).toBeGreaterThan(0);
    } finally {
      collector.closeAllConnections();
      await new Promise((r) => collector.close(r));
    }
  });
});
