import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import type { Role } from '@company-ai/contracts';
import { toErrorResponse, AppError } from './errors.js';
import { withRequestId, type Logger } from './logger.js';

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
  };
};

/** Hono app with request-id, access logging, a JSON 404 and the central error handler. */
export function createHttpApp(logger: Logger): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use(async (c, next) => {
    const requestId = c.req.header('x-request-id') ?? randomUUID();
    const log = withRequestId(logger, requestId);
    c.set('requestId', requestId);
    c.set('logger', log);
    c.header('x-request-id', requestId);
    const start = performance.now();
    await next();
    log.info(
      {
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        ms: Math.round(performance.now() - start),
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
