import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import type { Hono } from 'hono';
import { pino, type Logger } from 'pino';

export type { Logger };

export function createLogger(opts: { level: string; pretty: boolean }): Logger {
  return pino({
    level: opts.level,
    ...(opts.pretty ? { transport: { target: 'pino-pretty', options: { colorize: true } } } : {}),
  });
}

/** Listen on `port` (0 = pick a free one) and resolve once the socket is open. */
export function listen(app: Hono, port: number): Promise<{ server: Server; port: number }> {
  return new Promise((resolve) => {
    const server = serve({ fetch: app.fetch, port }, (info) =>
      resolve({ server: server as Server, port: info.port }),
    );
  });
}

/** Process entry helper: stop on SIGINT/SIGTERM after running `onShutdown`. */
export function exitOnSignals(server: Server, onShutdown: () => Promise<void>): void {
  const stop = () => {
    server.closeIdleConnections();
    server.close(() => void onShutdown().finally(() => process.exit(0)));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
