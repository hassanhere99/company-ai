import { createTracerFromEnv, type Tracer } from '@company-ai/telemetry';
import type { Config } from './config.js';

export { genai, noopTracer, withSpan, type Span, type Tracer } from '@company-ai/telemetry';

/** The service name on every span this process exports. */
export const API_SERVICE_NAME = 'company-ai-api';

/**
 * The one place the API's tracer is created. Modules never import the OpenTelemetry SDK: they are
 * handed a `Tracer` (or a `Span`) by `app.ts` and use the narrow interface from `@company-ai/telemetry`.
 * `OTEL_ENABLED=false` (the default under NODE_ENV=test) gives the no-op tracer.
 */
export function createApiTracer(config: Config): Tracer {
  return createTracerFromEnv(config, API_SERVICE_NAME);
}
