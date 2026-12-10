import { resolve } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { sql } from 'drizzle-orm';
import type { Config } from './core/config.js';
import { createDb } from './core/db.js';
import { createHttpApp } from './core/http.js';
import type { Logger } from './core/logger.js';
import { createRedis } from './core/redis.js';
import { createChatRoutes, createChatService } from './modules/chat/index.js';
import { createConversationsService } from './modules/conversations/index.js';
import { createHealthRoutes, createHealthService } from './modules/health/index.js';
import { createIdentityMiddleware } from './modules/identity/index.js';
import { createLlmProvider } from './modules/llm/index.js';
import { createPromptsService } from './modules/prompts/index.js';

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

  const conversations = createConversationsService({ db });
  const llm = createLlmProvider(config);
  // Reads and validates the template now: a missing or broken file stops startup.
  const prompts = createPromptsService({
    dir: resolve(config.PROMPTS_DIR),
    version: config.SYSTEM_PROMPT_VERSION,
  });
  const chat = createChatService({
    llm,
    conversations,
    model: config.MODEL_SMALL,
    prompts,
    persona: { company: config.COMPANY_NAME, assistantName: config.ASSISTANT_NAME },
    contextBudgetTokens: config.CONTEXT_BUDGET_TOKENS,
  });

  const app = createHttpApp(logger);
  app.route('/health', createHealthRoutes(health));
  app.use(
    '/chat/*',
    createIdentityMiddleware({ devUserId: config.DEV_USER_ID, devUserName: config.DEV_USER_NAME }),
  );
  app.route('/chat', createChatRoutes(chat));
  // Last, so it can never shadow an API route. Serves apps/web (index.html at /).
  if (config.WEB_DIR) app.use('/*', serveStatic({ root: resolve(config.WEB_DIR) }));

  return {
    app,
    async close() {
      redis.disconnect();
      await closeDb();
    },
  };
}
