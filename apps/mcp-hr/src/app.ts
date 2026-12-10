import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createDb, createMcpApp, type Logger } from '@company-ai/mcp-kit';
import type { Config } from './core/config.js';
import { createEmployeesService } from './modules/employees/index.js';
import { createLeaveService, registerLeaveTools } from './modules/leave/index.js';
import { createSalaryService, registerSalaryTools } from './modules/salary/index.js';
import { DEMO_PEOPLE, seedPeople, type DemoPerson } from './seed.js';

/** Where the SQL migrations live (generated from the modules' *.schema.ts). */
export const MIGRATIONS_FOLDER = new URL('../drizzle', import.meta.url).pathname;
/** The Postgres schema that holds every table of this server. */
export const DB_SCHEMA = 'hr';

/** Composition root of the HR MCP server: the only place its modules are built and wired. */
export function createHrApp(
  config: Pick<Config, 'DATABASE_URL' | 'MCP_SERVICE_TOKEN'>,
  logger: Logger,
  options: { now?: () => Date } = {},
) {
  const { db, close } = createDb(config.DATABASE_URL);
  const employees = createEmployeesService({ db });
  const leave = createLeaveService({ db, employees, now: options.now });
  const salary = createSalaryService({ db, employees });

  const app = createMcpApp({
    name: 'mcp-hr',
    logger,
    serviceToken: config.MCP_SERVICE_TOKEN,
    buildServer(caller) {
      const mcp = new McpServer({ name: 'acme-hr', version: '0.1.0' });
      registerLeaveTools(mcp, { service: leave, caller, logger });
      registerSalaryTools(mcp, { service: salary, caller, logger });
      return mcp;
    },
  });

  return {
    app,
    services: { employees, leave, salary },
    seed: (people: DemoPerson[] = DEMO_PEOPLE) => seedPeople({ employees, leave, salary }, people),
    close,
  };
}
