import { createLogger, exitOnSignals, listen, runMigrations } from '@company-ai/mcp-kit';
import { createJiraApp, DB_SCHEMA, MIGRATIONS_FOLDER } from './app.js';
import { loadConfig } from './core/config.js';

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

const logger = createLogger({ level: config.LOG_LEVEL, pretty: config.NODE_ENV === 'development' });
// This server owns its schema, so it creates it: no separate migrate command to remember.
await runMigrations({
  databaseUrl: config.DATABASE_URL,
  migrationsFolder: MIGRATIONS_FOLDER,
  schema: DB_SCHEMA,
});
const jira = createJiraApp(config, logger);

const { server, port } = await listen(jira.app, config.MCP_JIRA_PORT);
logger.info({ port }, 'mcp-jira listening');
exitOnSignals(server, jira.close);
