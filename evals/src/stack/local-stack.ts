import { fileURLToPath } from 'node:url';
import {
  createApp,
  createIngestApp,
  createLogger,
  createFakeProvider,
  loadConfig,
} from '@company-ai/api';
import { createHrApp, DEMO_PEOPLE } from '@company-ai/mcp-hr';
import { createJiraApp } from '@company-ai/mcp-jira';
import { createLogger as createMcpLogger, runMigrations } from '@company-ai/mcp-kit';
import { createSlackApp } from '@company-ai/mcp-slack';
import { startTestIssuer, TEST_API_CLIENT_SECRET } from '@company-ai/oidc/testkit';
import { serve as listen } from '@hono/node-server';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import Redis from 'ioredis';
import postgres from 'postgres';
import type { TokenSource } from '../runner.js';
import type { EvalUser } from '../suite.js';
import { scriptedRules, type Profile } from './behaviour.js';

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const REPO = here('../../../');

/** The four eval users and the roles of the dev realm (infra/keycloak/realm-acme.json). */
const USERS: Record<EvalUser, { email: string; name: string; role: string }> = {
  alice: { email: 'alice.siddiqui@acme.test', name: 'Alice Siddiqui', role: 'intern' },
  bob: { email: 'bob.hussain@acme.test', name: 'Bob Hussain', role: 'employee' },
  carol: { email: 'carol.fernandes@acme.test', name: 'Carol Fernandes', role: 'hr' },
  dave: { email: 'dave.mirza@acme.test', name: 'Dave Mirza', role: 'admin' },
};

export interface LocalStackOptions {
  /** `fake`: a scripted model and the fake embedder. `ollama`: the real models in the environment. */
  provider: 'fake' | 'ollama';
  /** For `fake` only. */
  profile?: Profile;
  /**
   * Any database on the Postgres server to use: the stack creates its own scratch database next to it
   * (and drops it on close), so a run never touches the data of the one named here.
   */
  databaseUrl: string;
  /** A Redis database that may be wiped (`FLUSHDB`) at the start of the run. */
  redisUrl: string;
  /** Environment for the API (`MODEL_SMALL`, ...). The lock's values come in here. */
  env?: Record<string, string>;
}

export interface LocalStack {
  apiUrl: string;
  tokens: TokenSource;
  close(): Promise<void>;
}

/** Listen on a free port. Any app with a fetch handler will do. */
async function serve(app: { fetch: (request: Request) => Response | Promise<Response> }) {
  const server = await new Promise<Server>((resolve) => {
    const s = listen({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () =>
      resolve(s as Server),
    );
  });
  const port = (server.address() as AddressInfo).port;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return { port, url: `http://127.0.0.1:${port}`, close };
}

/**
 * The whole system in this process, on real sockets, with a test identity provider instead of
 * Keycloak: the HR, Jira and Slack MCP servers, and the API (composition root, real Postgres and Redis)
 * on a free port. Only the model is the choice: scripted, or the real Ollama of the environment. State
 * is reset first (cache, limits), the four dev users are seeded, and `infra/docs` is ingested with the
 * embedder of the chosen provider.
 */
export async function startLocalStack(options: LocalStackOptions): Promise<LocalStack> {
  const scratch = await createScratchDatabase(options.databaseUrl);
  try {
    const stack = await startOn({ ...options, databaseUrl: scratch.url });
    return {
      ...stack,
      close: async () => {
        await stack.close();
        await scratch.drop();
      },
    };
  } catch (err) {
    await scratch.drop();
    throw err;
  }
}

/** `CREATE DATABASE` next to the given one; the name carries the process id so runs do not collide. */
async function createScratchDatabase(databaseUrl: string) {
  const name = `company_ai_eval_${process.pid}`;
  const admin = new URL(databaseUrl);
  admin.pathname = '/postgres';
  const target = new URL(databaseUrl);
  target.pathname = `/${name}`;
  const sql = postgres(admin.toString(), { max: 1, onnotice: () => undefined });
  await sql.unsafe(`drop database if exists "${name}" with (force)`);
  await sql.unsafe(`create database "${name}"`);
  return {
    url: target.toString(),
    drop: async () => {
      await sql.unsafe(`drop database if exists "${name}" with (force)`);
      await sql.end({ timeout: 5 });
    },
  };
}

async function startOn(o: LocalStackOptions): Promise<LocalStack> {
  const redis = new Redis(o.redisUrl);
  await redis.flushdb();
  await redis.quit();

  await runMigrations({
    databaseUrl: o.databaseUrl,
    migrationsFolder: here('../../../apps/api/drizzle'),
    schema: 'drizzle',
  });
  for (const server of ['hr', 'jira', 'slack']) {
    await runMigrations({
      databaseUrl: o.databaseUrl,
      migrationsFolder: here(`../../../apps/mcp-${server}/drizzle`),
      schema: server,
    });
  }

  const idp = await startTestIssuer();
  const quiet = createMcpLogger({ level: 'silent', pretty: false });
  const base = { DATABASE_URL: o.databaseUrl, OIDC_ISSUER: idp.issuer, OIDC_JWKS_URL: idp.jwksUrl };
  const hr = createHrApp({ ...base, MCP_HR_AUDIENCE: 'mcp-hr' }, quiet, {});
  await hr.seed(DEMO_PEOPLE);
  const jira = createJiraApp({ ...base, MCP_JIRA_AUDIENCE: 'mcp-jira' }, quiet, {});
  const slack = createSlackApp({ ...base, MCP_SLACK_AUDIENCE: 'mcp-slack' }, quiet, {});
  const [hrUp, jiraUp, slackUp] = await Promise.all([
    serve(hr.app),
    serve(jira.app),
    serve(slack.app),
  ]);

  const fake = o.provider === 'fake';
  const env = {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: o.databaseUrl,
    REDIS_URL: o.redisUrl,
    LLM_PROVIDER: o.provider,
    AUTH_MODE: 'oidc',
    OIDC_ISSUER: idp.issuer,
    OIDC_CLIENT_SECRET: TEST_API_CLIENT_SECRET,
    PROMPTS_DIR: here('../../../apps/api/src/modules/prompts/templates'),
    RBAC_FILE: here('../../../apps/api/src/modules/auth/rbac.yaml'),
    MCP_SERVERS: JSON.stringify([
      { name: 'hr', url: `${hrUp.url}/mcp` },
      { name: 'jira', url: `${jiraUp.url}/mcp` },
      { name: 'slack', url: `${slackUp.url}/mcp` },
    ]),
    TOOL_TIMEOUT_MS: '30000',
    // An eval run sends far more than one person would: limits would measure themselves, not the system.
    RATE_LIMIT_PER_MINUTE: '100000',
    RATE_LIMIT_DAILY_TOKENS: '1000000000',
    // The fake embedder (a bag of words) scores relevant chunks lower than a real model does.
    ...(fake ? { RAG_MIN_SCORE: '0.25' } : {}),
    ...o.env,
  };

  const ingestConfig = loadConfig({ ...env, AUTH_MODE: 'dev', MCP_SERVERS: '[]' });
  const ingest = createIngestApp(ingestConfig);
  try {
    const summary = await ingest.rag.ingest(`${REPO}infra/docs`, { prune: true });
    if (summary.failed.length > 0)
      throw new Error(`ingest failed: ${JSON.stringify(summary.failed)}`);
  } finally {
    await ingest.close();
  }

  const config = loadConfig(env);
  const api = createApp(config, createLogger(config), {
    ...(fake ? { llm: createFakeProvider({ rules: scriptedRules(o.profile ?? 'good') }) } : {}),
  });
  await api.start();
  const apiUp = await serve(api.app);

  return {
    apiUrl: apiUp.url,
    tokens: (user) =>
      idp.userToken({
        sub: `eval-${user}`,
        email: USERS[user].email,
        name: USERS[user].name,
        roles: [USERS[user].role],
      }),
    close: async () => {
      await apiUp.close();
      await api.close();
      await Promise.all([hrUp.close(), jiraUp.close(), slackUp.close()]);
      await Promise.all([hr.close(), jira.close(), slack.close()]);
      await idp.close();
    },
  };
}
