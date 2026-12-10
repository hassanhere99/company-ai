import { z } from 'zod';
import { createOtlpExporter, createSdkTracer } from './sdk.js';
import { noopTracer, type Tracer } from './tracer.js';

/**
 * The environment variables every app understands, to be spread into its own zod schema. Names follow
 * the OpenTelemetry convention where one exists.
 */
export const telemetryEnvShape = {
  /**
   * `false` switches tracing off completely. Unset: on, except when NODE_ENV=test (tests that look at
   * spans pass an in-memory tracer instead).
   */
  OTEL_ENABLED: z.enum(['true', 'false']).optional(),
  /** OTLP/HTTP collector base URL (Jaeger's default). `/v1/traces` is appended. */
  OTEL_EXPORTER_OTLP_ENDPOINT: z
    .url()
    .regex(/^https?:\/\//, 'must start with http:// or https://')
    .default('http://localhost:4318'),
  /**
   * Put the redacted question and answer in spans, for debugging on a laptop. Refused when
   * NODE_ENV=production.
   */
  OTEL_CAPTURE_CONTENT: z.enum(['true', 'false']).default('false'),
};

export interface TelemetryEnv {
  NODE_ENV: 'development' | 'test' | 'production';
  OTEL_ENABLED?: 'true' | 'false' | undefined;
  OTEL_EXPORTER_OTLP_ENDPOINT: string;
  OTEL_CAPTURE_CONTENT: 'true' | 'false';
}

/** Problems to report from a schema's `superRefine`: content capture must never reach production. */
export function telemetryProblems(env: TelemetryEnv): string[] {
  return env.OTEL_CAPTURE_CONTENT === 'true' && env.NODE_ENV === 'production'
    ? [
        'OTEL_CAPTURE_CONTENT=true is not allowed when NODE_ENV=production: spans would carry what people type',
      ]
    : [];
}

/** The tracer this configuration asks for: the OTLP exporter, or the no-op one when disabled. */
export function createTracerFromEnv(env: TelemetryEnv, serviceName: string): Tracer {
  const enabled = (env.OTEL_ENABLED ?? (env.NODE_ENV === 'test' ? 'false' : 'true')) === 'true';
  if (!enabled) return noopTracer;
  return createSdkTracer({
    serviceName,
    exporter: createOtlpExporter(env.OTEL_EXPORTER_OTLP_ENDPOINT),
    captureContent: env.OTEL_CAPTURE_CONTENT === 'true',
    production: env.NODE_ENV === 'production',
  });
}
