import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createDb, createMcpApp, type Logger } from '@company-ai/mcp-kit';
import type { Config } from './core/config.js';
import { createMessagesService, registerMessageTools } from './modules/messages/index.js';

/** Where the SQL migrations live (generated from the modules' *.schema.ts). */
export const MIGRATIONS_FOLDER = new URL('../drizzle', import.meta.url).pathname;
/** The Postgres schema that holds every table of this server. */
export const DB_SCHEMA = 'slack';

/** Composition root of the Slack MCP server: the only place its modules are built and wired. */
export function createSlackApp(
  config: Pick<Config, 'DATABASE_URL' | 'MCP_SERVICE_TOKEN'>,
  logger: Logger,
) {
  const { db, close } = createDb(config.DATABASE_URL);
  const messages = createMessagesService({ db });

  const app = createMcpApp({
    name: 'mcp-slack',
    logger,
    serviceToken: config.MCP_SERVICE_TOKEN,
    buildServer(caller) {
      const mcp = new McpServer({ name: 'acme-slack', version: '0.1.0' });
      registerMessageTools(mcp, { service: messages, caller, logger });
      return mcp;
    },
  });

  return { app, services: { messages }, close };
}
