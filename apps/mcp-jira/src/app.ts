import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createDb, createMcpApp, type Logger } from '@company-ai/mcp-kit';
import { createTokenVerifier, defaultJwksUrl } from '@company-ai/oidc';
import type { Tracer } from '@company-ai/telemetry';
import type { Config } from './core/config.js';
import { createTicketsService, registerTicketTools } from './modules/tickets/index.js';

/** Where the SQL migrations live (generated from the modules' *.schema.ts). */
export const MIGRATIONS_FOLDER = new URL('../drizzle', import.meta.url).pathname;
/** The Postgres schema that holds every table of this server. */
export const DB_SCHEMA = 'jira';

/** Composition root of the Jira MCP server: the only place its modules are built and wired. */
export function createJiraApp(
  config: Pick<Config, 'DATABASE_URL' | 'OIDC_ISSUER' | 'OIDC_JWKS_URL' | 'MCP_JIRA_AUDIENCE'>,
  logger: Logger,
  options: { tracer?: Tracer } = {},
) {
  const { db, close } = createDb(config.DATABASE_URL);
  const tickets = createTicketsService({ db });

  const app = createMcpApp({
    name: 'mcp-jira',
    logger,
    ...(options.tracer ? { tracer: options.tracer } : {}),
    // Only tokens whose `aud` is this server's own name get in (never the API's token, never another
    // server's): the caller's identity is what the token says and nothing else.
    verifier: createTokenVerifier({
      issuer: config.OIDC_ISSUER,
      audience: config.MCP_JIRA_AUDIENCE,
      jwksUrl: config.OIDC_JWKS_URL ?? defaultJwksUrl(config.OIDC_ISSUER),
    }),
    buildServer(caller) {
      const mcp = new McpServer({ name: 'acme-jira', version: '0.1.0' });
      registerTicketTools(mcp, { service: tickets, caller, logger });
      return mcp;
    },
  });

  return { app, services: { tickets }, close };
}
