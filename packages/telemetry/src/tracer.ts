/**
 * The narrow tracing interface every module codes against. No module imports the OpenTelemetry SDK:
 * they receive a `Tracer` (see `createTracer`) or the no-op one, and tests pass the in-memory one.
 *
 * Spans are passed explicitly (`span.child(...)`), never through hidden global context, because a
 * streamed answer is produced by async generators and their consumers: implicit context would end up
 * attached to the wrong request.
 */
export type AttributeValue = string | number | boolean | string[] | number[] | boolean[];
/** `undefined` values are skipped, so callers can pass optional facts without an `if`. */
export type Attributes = Record<string, AttributeValue | undefined>;
export type SpanKind = 'internal' | 'server' | 'client';

/** A parent that lives in another process: what `Tracer.extract` makes of a `traceparent` header. */
export interface RemoteParent {
  readonly remote: true;
}

export interface Span {
  /** The 32 hex characters of the trace this span belongs to; undefined when tracing is off. */
  readonly traceId: string | undefined;
  /** True when `setContent` records anything. Lets a caller skip the work of redacting text for nothing. */
  readonly capturesContent: boolean;
  setAttributes(attributes: Attributes): void;
  /**
   * Attach text (a question, an answer) for local debugging. Does nothing unless the tracer was
   * created with `captureContent`, which is refused in production. The caller must pass text that
   * has already been through PII redaction.
   */
  setContent(attributes: Record<string, string>): void;
  /**
   * Mark the span failed. Only the error's type is kept, never its message: messages carry driver
   * text, hosts and sometimes the very data a request was about.
   */
  fail(reason: unknown): void;
  end(): void;
  child(name: string, attributes?: Attributes, kind?: SpanKind): Span;
  /** W3C `traceparent` (and `tracestate`) to put on an outgoing request so the callee joins this trace. */
  propagationHeaders(): Record<string, string>;
}

export interface Tracer {
  /** False for the no-op tracer. */
  readonly enabled: boolean;
  readonly captureContent: boolean;
  startSpan(
    name: string,
    options?: { attributes?: Attributes; kind?: SpanKind; parent?: Span | RemoteParent },
  ): Span;
  /** Read the caller's trace from request headers; undefined when there is none or it is malformed. */
  extract(headers: {
    traceparent?: string | undefined;
    tracestate?: string | undefined;
  }): RemoteParent | undefined;
  /** Send what is buffered and stop. */
  shutdown(): Promise<void>;
}

const NOOP_SPAN: Span = {
  traceId: undefined,
  capturesContent: false,
  setAttributes: () => undefined,
  setContent: () => undefined,
  fail: () => undefined,
  end: () => undefined,
  child: () => NOOP_SPAN,
  propagationHeaders: () => ({}),
};

/** Tracing switched off (`OTEL_ENABLED=false`): every call is free and nothing is exported. */
export const noopTracer: Tracer = {
  enabled: false,
  captureContent: false,
  startSpan: () => NOOP_SPAN,
  extract: () => undefined,
  shutdown: () => Promise.resolve(),
};

/** Run `body` inside a child span of `parent`: ended however `body` ends, failed if it throws. */
export async function withSpan<T>(
  parent: Span,
  name: string,
  attributes: Attributes | undefined,
  body: (span: Span) => Promise<T> | T,
): Promise<T> {
  const span = parent.child(name, attributes);
  try {
    return await body(span);
  } catch (err) {
    span.fail(err);
    throw err;
  } finally {
    span.end();
  }
}
