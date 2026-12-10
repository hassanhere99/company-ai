import { SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { createSdkTracer } from './sdk.js';
import type { Attributes, Tracer } from './tracer.js';

function serviceOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function statusOf(code: SpanStatusCode): FinishedSpan['status'] {
  return code === SpanStatusCode.ERROR ? 'error' : code === SpanStatusCode.OK ? 'ok' : 'unset';
}

/** A finished span, flattened for assertions. */
export interface FinishedSpan {
  name: string;
  service: string;
  traceId: string;
  spanId: string;
  parentSpanId: string | undefined;
  attributes: Record<string, unknown>;
  status: 'ok' | 'error' | 'unset';
  /** Start time in milliseconds since the epoch (fractional). `spans()` is sorted by it. */
  startedAt: number;
}

export interface InMemoryTelemetry {
  /** One tracer per service. They share the exporter, so spans of several "processes" end up together. */
  tracerFor(service: string, options?: { captureContent?: boolean }): Tracer;
  /** Finished spans, in the order they began. */
  spans(): FinishedSpan[];
  byName(name: string | RegExp): FinishedSpan[];
  reset(): void;
}

/**
 * Tracing for tests: spans are kept in memory (and exported the moment they end). Pass
 * `tracerFor('company-ai-api')` to the app under test, then read `spans()`.
 */
export function createInMemoryTelemetry(): InMemoryTelemetry {
  const exporter = new InMemorySpanExporter();
  /** Parents before children, so a tie on the clock still reads in call order. */
  const byStart = (all: FinishedSpan[]): FinishedSpan[] => {
    const parent = new Map(all.map((s) => [s.spanId, s.parentSpanId]));
    const depth = (id: string | undefined): number =>
      id === undefined || !parent.has(id) ? 0 : 1 + depth(parent.get(id));
    return all.sort((a, b) => a.startedAt - b.startedAt || depth(a.spanId) - depth(b.spanId));
  };
  const spans = (): FinishedSpan[] =>
    byStart(
      exporter.getFinishedSpans().map((s) => ({
        name: s.name,
        service: serviceOf(s.resource.attributes['service.name']),
        traceId: s.spanContext().traceId,
        spanId: s.spanContext().spanId,
        parentSpanId: s.parentSpanContext?.spanId,
        attributes: { ...s.attributes } as Attributes,
        status: statusOf(s.status.code),
        startedAt: s.startTime[0] * 1000 + s.startTime[1] / 1e6,
      })),
    );
  return {
    tracerFor: (service, options = {}) => {
      return createSdkTracer({
        serviceName: service,
        exporter,
        processor: 'simple',
        captureContent: options.captureContent === true,
      });
    },
    spans,
    byName: (name) =>
      spans().filter((s) => (typeof name === 'string' ? s.name === name : name.test(s.name))),
    reset: () => exporter.reset(),
  };
}
