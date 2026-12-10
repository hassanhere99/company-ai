import { AsyncLocalStorage } from 'node:async_hooks';
import type { Span } from '@company-ai/telemetry';

/**
 * The span the current MCP request is being served under. It exists so the database client can hang
 * its spans under the right parent without every repo passing one around. This is the only place the
 * repository uses implicit context, and only inside one awaited request (see docs/adr/0005).
 */
const current = new AsyncLocalStorage<Span>();

/** Run `body` with `span` as the current span (no span: just run it). */
export function runInSpan<T>(span: Span | undefined, body: () => T): T {
  return span ? current.run(span, body) : body();
}

/** The span of the request being served, if tracing is on and we are inside one. */
export function currentSpan(): Span | undefined {
  return current.getStore();
}

/** The SQL verb ("select", "insert", ...) and nothing else: no table, no text, no values. */
function operationOf(query: unknown): string {
  return typeof query === 'string'
    ? (/^\s*(\w+)/.exec(query)?.[1]?.toLowerCase() ?? 'query')
    : 'query';
}

interface Thenable {
  then: (...args: unknown[]) => unknown;
}

/**
 * Wrap a postgres.js client so each statement run inside a traced request becomes a `db.query` span
 * (child of `currentSpan()`). Outside a request (migrations, seeding) nothing is traced. The span holds
 * the operation and the outcome, never the SQL text or its parameters.
 */
export function traceClient<T extends object>(client: T): T {
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (prop !== 'unsafe' || typeof value !== 'function') return value;
      return (query: unknown, ...rest: unknown[]) => {
        const pending = (value as (...a: unknown[]) => Thenable).call(target, query, ...rest);
        const parent = currentSpan();
        if (!parent) return pending;
        const span = parent.child(
          'db.query',
          { 'db.system.name': 'postgresql', 'db.operation.name': operationOf(query) },
          'client',
        );
        // The statement runs when it is awaited, so that is when the span ends.
        const originalThen = pending.then.bind(pending);
        let ended = false;
        const finish = (err?: unknown) => {
          if (ended) return;
          ended = true;
          if (err !== undefined) span.fail(err);
          span.end();
        };
        pending.then = (onFulfilled: unknown, onRejected: unknown) =>
          originalThen(
            (v: unknown) => {
              finish();
              return typeof onFulfilled === 'function'
                ? (onFulfilled as (x: unknown) => unknown)(v)
                : v;
            },
            (e: unknown) => {
              finish(e);
              if (typeof onRejected === 'function')
                return (onRejected as (x: unknown) => unknown)(e);
              throw e;
            },
          );
        return pending;
      };
    },
  });
}
