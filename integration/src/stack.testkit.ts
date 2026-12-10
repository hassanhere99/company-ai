import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createApp, createIngestApp, createLogger, loadConfig } from '@company-ai/api';
import type { LLMProvider } from '@company-ai/api';
import { createHrApp } from '@company-ai/mcp-hr';
import type { DemoPerson } from '@company-ai/mcp-hr';
import { createJiraApp } from '@company-ai/mcp-jira';
import { createDb, createLogger as createMcpLogger, listen } from '@company-ai/mcp-kit';
import { createSlackApp } from '@company-ai/mcp-slack';
import { startTestIssuer, TEST_API_CLIENT_SECRET, type TestIssuer } from '@company-ai/oidc/testkit';
import type { Tracer } from '@company-ai/telemetry';
import type { Hono } from 'hono';
import type { Server } from 'node:http';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from '../test/env.js';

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

export { startTestIssuer, type TestIssuer };

/** What each MCP server needs to verify tokens from the test provider, for its own audience. */
const hrConfig = (idp: TestIssuer) => ({
  DATABASE_URL: TEST_DATABASE_URL,
  OIDC_ISSUER: idp.issuer,
  OIDC_JWKS_URL: idp.jwksUrl,
  MCP_HR_AUDIENCE: 'mcp-hr',
});
const jiraConfig = (idp: TestIssuer) => ({
  DATABASE_URL: TEST_DATABASE_URL,
  OIDC_ISSUER: idp.issuer,
  OIDC_JWKS_URL: idp.jwksUrl,
  MCP_JIRA_AUDIENCE: 'mcp-jira',
});
const slackConfig = (idp: TestIssuer) => ({
  DATABASE_URL: TEST_DATABASE_URL,
  OIDC_ISSUER: idp.issuer,
  OIDC_JWKS_URL: idp.jwksUrl,
  MCP_SLACK_AUDIENCE: 'mcp-slack',
});

/** The real HR MCP server, on a random (or given) port. `seed` adds people to its database. */
export async function startHr(idp: TestIssuer, port = 0, tracer?: Tracer) {
  const hr = createHrApp(hrConfig(idp), mcpLogger, {
    now: () => TODAY,
    ...(tracer ? { tracer } : {}),
  });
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

export async function startJira(idp: TestIssuer, tracer?: Tracer) {
  const jira = createJiraApp(jiraConfig(idp), mcpLogger, tracer ? { tracer } : {});
  const running = await serve(jira.app);
  return {
    ...running,
    close: async () => {
      await running.close();
      await jira.close();
    },
  };
}

export async function startSlack(idp: TestIssuer, tracer?: Tracer) {
  const slack = createSlackApp(slackConfig(idp), mcpLogger, tracer ? { tracer } : {});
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
  idp: TestIssuer;
  llm: LLMProvider;
  person: DemoPerson;
  /** Roles in the person's token. Default: intern. */
  roles?: string[];
  servers: { name: string; url: string }[];
  /** Seconds a human has to approve. */
  confirmTtlSeconds?: number;
  /** Tracing for the API (default: none). Give the MCP servers a tracer of the same in-memory exporter to see one trace. */
  tracer?: Tracer;
  /** Extra configuration, e.g. RAG_MIN_SCORE (the fake embedder scores lower than a real model). */
  env?: Record<string, string>;
}) {
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: TEST_REDIS_URL,
    LLM_PROVIDER: 'fake',
    AUTH_MODE: 'oidc',
    OIDC_ISSUER: options.idp.issuer,
    OIDC_CLIENT_SECRET: TEST_API_CLIENT_SECRET,
    PROMPTS_DIR: fileURLToPath(
      new URL('../../apps/api/src/modules/prompts/templates', import.meta.url),
    ),
    RBAC_FILE: fileURLToPath(new URL('../../apps/api/src/modules/auth/rbac.yaml', import.meta.url)),
    MCP_SERVERS: JSON.stringify(options.servers),
    TOOL_TIMEOUT_MS: '5000',
    TOOL_CONFIRM_TTL_SECONDS: String(options.confirmTtlSeconds ?? 300),
    MCP_DISCOVERY_RETRY_MS: '100',
    CACHE_ENABLED: 'off', // these tests count model calls: the cache has its own tests (chat.cache.test.ts)
    ...options.env,
  });
  const api = createApp(config, createLogger(config), {
    llm: options.llm,
    ...(options.tracer ? { tracer: options.tracer } : {}),
  });
  await api.start();

  /** The app as one person's browser would call it: every request carries their API token. */
  const asUser = async (user: { sub?: string; email: string; name?: string; roles: string[] }) => {
    const sub = user.sub ?? `user-${randomUUID()}`;
    const token = await options.idp.userToken({
      sub,
      email: user.email,
      name: user.name,
      roles: user.roles,
    });
    const app = {
      request: (path: string, init: RequestInit = {}) =>
        api.app.request(path, {
          ...init,
          headers: {
            ...(init.headers as Record<string, string> | undefined),
            authorization: `Bearer ${token}`,
          },
        }),
    };
    return { app, sub, token };
  };
  const self = await asUser({
    email: options.person.email,
    name: options.person.fullName,
    roles: options.roles ?? ['intern'],
  });
  return { ...api, app: self.app, sub: self.sub, token: self.token, asUser };
}

/** Put `infra/docs` into the knowledge base with the fake embedder (what the API under test uses). */
export async function ingestKnowledgeBase(): Promise<void> {
  const config = loadConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: TEST_REDIS_URL,
    LLM_PROVIDER: 'fake',
    AUTH_MODE: 'dev',
  });
  const ingest = createIngestApp(config);
  try {
    const summary = await ingest.rag.ingest(
      fileURLToPath(new URL('../../infra/docs', import.meta.url)),
    );
    if (summary.failed.length > 0)
      throw new Error(`ingest failed: ${JSON.stringify(summary.failed)}`);
  } finally {
    await ingest.close();
  }
}
