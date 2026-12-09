import { sql } from 'drizzle-orm';
import type { Config } from './core/config.js';
import { createDb } from './core/db.js';
import { createHttpApp } from './core/http.js';
import type { Logger } from './core/logger.js';
import { createRedis } from './core/redis.js';
import { createHealthRoutes, createHealthService } from './modules/health/index.js';

/**
 * Composition root. The only place where modules are constructed and wired together.
 * Every other file receives its dependencies as arguments.
 */
export function createApp(config: Config, logger: Logger) {
  const { db, close: closeDb } = createDb(config.DATABASE_URL);
  const redis = createRedis(config.REDIS_URL);
  // Without an error listener ioredis would crash the process on connection errors.
  redis.on('error', (err) => logger.warn({ err }, 'redis error'));

  const health = createHealthService({
    checks: {
      database: async () => void (await db.execute(sql`select 1`)),
      redis: async () => void (await redis.ping()),
    },
  });

  const app = createHttpApp(logger);
  app.route('/health', createHealthRoutes(health));

  return {
    app,
    async close() {
      redis.disconnect();
      await closeDb();
    },
  };
}
