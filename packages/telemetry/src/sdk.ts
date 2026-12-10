import {
  ROOT_CONTEXT,
  SpanKind as OtelSpanKind,
  SpanStatusCode,
  trace,
  defaultTextMapGetter,
  defaultTextMapSetter,
  type Context,
  type Span as OtelSpan,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanExporter,
} from '@opentelemetry/sdk-trace';
import {
  type AttributeValue,
  type Attributes,
  type RemoteParent,
  type Span,
  type SpanKind,
  type Tracer,
} from './tracer.js';

/** Longest attribute string we keep: a safety net, so a span can never carry a whole document. */
const MAX_ATTRIBUTE_CHARS = 2000;

const propagator = new W3CTraceContextPropagator();

const KINDS: Record<SpanKind, OtelSpanKind> = {
  internal: OtelSpanKind.INTERNAL,
  server: OtelSpanKind.SERVER,
  client: OtelSpanKind.CLIENT,
};

function clean(attributes: Attributes | undefined): Record<string, AttributeValue> {
  const out: Record<string, AttributeValue> = {};
  for (const [key, value] of Object.entries(attributes ?? {})) {
    if (value === undefined) continue;
    out[key] = typeof value === 'string' ? value.slice(0, MAX_ATTRIBUTE_CHARS) : value;
  }
  return out;
}

class SdkRemoteParent implements RemoteParent {
  readonly remote = true as const;
  constructor(readonly context: Context) {}
}

class SdkSpanImpl implements Span {
  constructor(
    private readonly owner: Tracer,
    readonly raw: OtelSpan,
    private readonly capture: boolean,
  ) {}
  get traceId() {
    return this.raw.spanContext().traceId;
  }
  get capturesContent() {
    return this.capture;
  }
  setAttributes(attributes: Attributes) {
    this.raw.setAttributes(clean(attributes));
  }
  setContent(attributes: Record<string, string>) {
    if (this.capture) this.raw.setAttributes(clean(attributes));
  }
  fail(reason: unknown) {
    const type =
      typeof reason === 'string' ? reason : reason instanceof Error ? reason.name : 'unknown_error';
    this.raw.setAttribute('error.type', type);
    this.raw.setStatus({ code: SpanStatusCode.ERROR });
  }
  end() {
    this.raw.end();
  }
  child(name: string, attributes?: Attributes, kind?: SpanKind) {
    return this.owner.startSpan(name, {
      ...(attributes ? { attributes } : {}),
      ...(kind ? { kind } : {}),
      parent: this,
    });
  }
  propagationHeaders() {
    const carrier: Record<string, string> = {};
    propagator.inject(trace.setSpan(ROOT_CONTEXT, this.raw), carrier, defaultTextMapSetter);
    return carrier;
  }
}

export interface SdkTracerOptions {
  /** `service.name` of every span: `company-ai-api`, `mcp-hr`, ... */
  serviceName: string;
  /** Where spans go. */
  exporter: SpanExporter;
  /** `batch` in production (spans leave in groups); `simple` in tests (spans are exported at once). */
  processor?: 'batch' | 'simple';
  /** Attach redacted text to spans. Refused when `production` is true. */
  captureContent?: boolean;
  production?: boolean;
}

/** A tracer on top of the OpenTelemetry SDK. Not registered globally: several can live in one process. */
export function createSdkTracer(options: SdkTracerOptions): Tracer {
  const captureContent = options.captureContent === true;
  if (captureContent && options.production) {
    throw new Error(
      'OTEL_CAPTURE_CONTENT=true is not allowed in production: spans would carry what people typed',
    );
  }
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': options.serviceName }),
    spanProcessors: [
      options.processor === 'simple'
        ? new SimpleSpanProcessor({ exporter: options.exporter })
        : new BatchSpanProcessor({ exporter: options.exporter }),
    ],
  });
  const otel = provider.getTracer('company-ai');

  const tracer: Tracer = {
    enabled: true,
    captureContent,
    startSpan(name, opts = {}) {
      const parentContext =
        opts.parent instanceof SdkSpanImpl
          ? trace.setSpan(ROOT_CONTEXT, opts.parent.raw)
          : opts.parent instanceof SdkRemoteParent
            ? opts.parent.context
            : ROOT_CONTEXT;
      const span = otel.startSpan(
        name,
        { kind: KINDS[opts.kind ?? 'internal'], attributes: clean(opts.attributes) },
        parentContext,
      );
      return new SdkSpanImpl(tracer, span, captureContent);
    },
    extract(headers) {
      const carrier: Record<string, string> = {};
      if (headers.traceparent) carrier.traceparent = headers.traceparent;
      if (headers.tracestate) carrier.tracestate = headers.tracestate;
      const extracted = propagator.extract(ROOT_CONTEXT, carrier, defaultTextMapGetter);
      return trace.getSpanContext(extracted) ? new SdkRemoteParent(extracted) : undefined;
    },
    async shutdown() {
      await provider.shutdown();
    },
  };

  return tracer;
}

/** The OTLP/HTTP exporter pointed at a collector such as Jaeger (`http://localhost:4318`). */
export function createOtlpExporter(endpoint: string): SpanExporter {
  return new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, '')}/v1/traces` });
}
