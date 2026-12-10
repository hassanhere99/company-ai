import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { routePath } from 'hono/route';
import type { Role } from '@company-ai/contracts';
import { toErrorResponse, AppError } from './errors.js';
import { withRequestId, type Logger } from './logger.js';
import { noopTracer, type Span, type Tracer } from './telemetry.js';

export type AppEnv = {
  Variables: {
    requestId: string;
    logger: Logger;
    userId?: string;
    userName?: string;
    userEmail?: string;
    userRoles?: Role[];
    /** The caller's raw access token (empty in dev mode). Never log it. */
    userToken?: string;
    /** The root span of this request. Handlers hang their own spans under it. */
    span: Span;
    /**
     * A handler that streams sets this and ends the span itself (`endSpan`) when the stream is
     * over; the HTTP middleware returns before the body has been written.
     */
    deferSpanEnd?: boolean;
    /** Ends the root span once, whoever calls it first. */
    endSpan: () => void;
  };
};

/**
 * Hono app with request-id, a root span and the `X-Trace-Id` header, access logging, a JSON 404 and
 * the central error handler. The tracer defaults to the no-op one.
 */
export function createHttpApp(logger: Logger, tracer: Tracer = noopTracer): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use(async (c, next) => {
    const requestId = c.req.header('x-request-id') ?? randomUUID();
    const log = withRequestId(logger, requestId);
    c.set('requestId', requestId);
    c.set('logger', log);
    c.header('x-request-id', requestId);

    // A new trace per request: a traceparent sent by a browser is not trusted to pick our trace id.
    const span = tracer.startSpan('HTTP request', {
      kind: 'server',
      attributes: {
        'http.request.method': c.req.method,
        'url.path': c.req.path,
        'request.id': requestId,
      },
    });
    let ended = false;
    c.set('span', span);
    c.set('endSpan', () => {
      if (ended) return;
      ended = true;
      span.setAttributes({
        'http.route': routePath(c, -1),
        'http.response.status_code': c.res.status,
      });
      if (c.res.status >= 500) span.fail(`http_${c.res.status}`);
      span.end();
    });
    // Known before anything can fail, so even an error response can be found in Jaeger.
    if (span.traceId) c.header('x-trace-id', span.traceId);

    const start = performance.now();
    await next();
    if (!c.get('deferSpanEnd')) c.get('endSpan')();
    log.info(
      {
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        ms: Math.round(performance.now() - start),
        ...(span.traceId ? { traceId: span.traceId } : {}),
      },
      'request',
    );
  });

  app.notFound((c) => {
    const { status, body } = toErrorResponse(AppError.notFound(), c.get('requestId'));
    return c.json(body, status as 404);
  });

  app.onError((err, c) => {
    const { status, body } = toErrorResponse(err, c.get('requestId'));
    if (status >= 500) c.get('logger').error({ err }, 'unhandled error');
    return c.json(body, status as 500, err instanceof AppError ? err.headers : undefined);
  });

  return app;
}

export interface RunningServer {
  server: Server;
  close(): Promise<void>;
}

/** Start listening and stop gracefully on SIGINT/SIGTERM: drain HTTP, then run onShutdown. */
export function startServer(
  app: Hono<AppEnv>,
  opts: { port: number; logger: Logger; onShutdown: () => Promise<void> },
): RunningServer {
  const server = serve({ fetch: app.fetch, port: opts.port }, (info) => {
    opts.logger.info({ port: info.port }, 'listening');
  }) as Server;

  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= new Promise<void>((resolve) => {
      opts.logger.info('shutting down');
      const force = setTimeout(() => {
        opts.logger.warn('forcing shutdown after timeout');
        server.closeAllConnections();
      }, 10_000);
      force.unref();
      server.close(() => {
        opts.onShutdown().then(
          () => resolve(),
          (err: unknown) => {
            opts.logger.error({ err }, 'error during shutdown');
            resolve();
          },
        );
      });
      server.closeIdleConnections();
    }));

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void close().then(() => process.exit(0)));
  }
  return { server, close };
}
