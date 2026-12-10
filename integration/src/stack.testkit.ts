import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createApp, createLogger, loadConfig } from '@company-ai/api';
import type { LLMProvider } from '@company-ai/api';
import { createHrApp } from '@company-ai/mcp-hr';
import type { DemoPerson } from '@company-ai/mcp-hr';
import { createJiraApp } from '@company-ai/mcp-jira';
import { createDb, createLogger as createMcpLogger, listen } from '@company-ai/mcp-kit';
import { createSlackApp } from '@company-ai/mcp-slack';
import type { Hono } from 'hono';
import type { Server } from 'node:http';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from '../test/env.js';

export const SERVICE_TOKEN = 'integration-service-token-0123456789';

/** "Today" for the HR server, so dates in the tests are never in the past. */
export const TODAY = new Date('2026-12-10T09:00:00Z');

const mcpLogger = createMcpLogger({ level: 'silent', pretty: false });

/** Direct database access, only to look at rows the servers wrote. */
export const testDb = createDb(TEST_DATABASE_URL).db;

export interface RunningMcp {
  url: string;
  port: number;
  close(): Promise<void>;
}

async function serve(app: Hono, port = 0): Promise<RunningMcp & { server: Server }> {
  const started = await listen(app, port);
  return {
    server: started.server,
    port: started.port,
    url: `http://127.0.0.1:${started.port}/mcp`,
    close: () =>
      new Promise<void>((resolve) => {
        started.server.closeAllConnections();
        started.server.close(() => resolve());
      }),
  };
}

const serverConfig = { DATABASE_URL: TEST_DATABASE_URL, MCP_SERVICE_TOKEN: SERVICE_TOKEN };

/** The real HR MCP server, on a random (or given) port. `seed` adds people to its database. */
export async function startHr(port = 0) {
  const hr = createHrApp(serverConfig, mcpLogger, { now: () => TODAY });
  const running = await serve(hr.app, port);
  return {
    ...running,
    seed: hr.seed,
    close: async () => {
      await running.close();
      await hr.close();
    },
  };
}

export async function startJira() {
  const jira = createJiraApp(serverConfig, mcpLogger);
  const running = await serve(jira.app);
  return {
    ...running,
    close: async () => {
      await running.close();
      await jira.close();
    },
  };
}

export async function startSlack() {
  const slack = createSlackApp(serverConfig, mcpLogger);
  const running = await serve(slack.app);
  return {
    ...running,
    close: async () => {
      await running.close();
      await slack.close();
    },
  };
}

/** A person with a random email, so tests never share balances. */
export function newPerson(patch: Partial<DemoPerson> = {}): DemoPerson {
  const id = randomUUID().slice(0, 8);
  return {
    email: `it.${id}@acme.test`,
    fullName: `Integration ${id}`,
    title: 'Intern',
    monthlySalary: 60_000,
    balances: { annual: 6, sick: 5, casual: 2 },
    ...patch,
  };
}

/**
 * The real API (composition root, real Postgres and Redis) acting as `person`, talking to the given
 * MCP servers over HTTP. Only the language model is scripted.
 */
export async function startApi(options: {
  llm: LLMProvider;
  person: DemoPerson;
  servers: { name: string; url: string }[];
  /** Seconds a human has to approve. */
  confirmTtlSeconds?: number;
}) {
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: TEST_REDIS_URL,
    LLM_PROVIDER: 'fake',
    AUTH_MODE: 'dev',
    DEV_USER_ID: `user-${randomUUID()}`,
    DEV_USER_NAME: 'Integration User',
    DEV_USER_EMAIL: options.person.email,
    DEV_USER_ROLES: 'intern',
    PROMPTS_DIR: fileURLToPath(
      new URL('../../apps/api/src/modules/prompts/templates', import.meta.url),
    ),
    RBAC_FILE: fileURLToPath(new URL('../../apps/api/src/modules/auth/rbac.yaml', import.meta.url)),
    MCP_SERVERS: JSON.stringify(options.servers),
    MCP_SERVICE_TOKEN: SERVICE_TOKEN,
    TOOL_TIMEOUT_MS: '5000',
    TOOL_CONFIRM_TTL_SECONDS: String(options.confirmTtlSeconds ?? 300),
    MCP_DISCOVERY_RETRY_MS: '100',
  });
  const api = createApp(config, createLogger(config), { llm: options.llm });
  await api.start();
  return api;
}
