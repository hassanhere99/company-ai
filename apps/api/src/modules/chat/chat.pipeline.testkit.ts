import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Role } from '@company-ai/contracts';
import { afterAll, beforeAll } from 'vitest';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from '../../../test/test-env.js';
import { createDb } from '../../core/db.js';
import type { Tracer } from '../../core/telemetry.js';
import { createHttpApp } from '../../core/http.js';
import { createLogger } from '../../core/logger.js';
import { createRedis } from '../../core/redis.js';
import { createAuthService } from '../auth/index.js';
import { createCacheService } from '../cache/index.js';
import { createConversationsService } from '../conversations/index.js';
import { createDevIdentity } from '../identity/index.js';
import { createLimitsService, type LimitsConfig } from '../limits/index.js';
import { createFakeProvider, type LLMProvider } from '../llm/index.js';
import { createPromptsService } from '../prompts/index.js';
import { createRagService, type RagService, type RetrievedChunk } from '../rag/index.js';
import type { RouterConfig } from '../router/index.js';
import { createToolsService, type McpConnector } from '../tools/index.js';
import type { LlmCallEntry } from '../usage/index.js';
import {
  expectedPromptTrace,
  recordingAudit,
  testGuardrails,
  testRouterConfig,
} from './chat.testkit.js';
import { createChatRoutes, createChatService } from './index.js';

/**
 * The layer 7 request pipeline with REAL Postgres, Redis, retrieval over infra/docs, cache and limits,
 * and a scripted model. Each test builds its own pipeline; tests that must not see each other's
 * cache entries use their own model ids (they are part of the cache scope), so nothing is flushed.
 */
export const { db, close: closeDb } = createDb(TEST_DATABASE_URL);
export const redis = createRedis(TEST_REDIS_URL);
export const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
export const conversations = createConversationsService({ db });
export const DOCS = fileURLToPath(new URL('../../../../../infra/docs', import.meta.url));

export const ragConfig = {
  model: 'nomic-embed-text',
  identity: 'fake:nomic-embed-text',
  documentPrefix: 'search_document: ',
  queryPrefix: 'search_query: ',
  batchSize: 16,
  topK: 4,
  minScore: 0.25, // tuned for the fake bag-of-words embedder (see rag.service.test.ts)
  chunkTokens: 500,
  chunkOverlap: 0.15,
};

/** The embedding model: always the fake one, whatever scripted model answers the chat. */
export const embedder = createFakeProvider();
export const rag = createRagService({ db, llm: embedder, config: ragConfig });

/** Call once per test file: a Redis connection that is ready, and the knowledge base equal to infra/docs. */
export function useKnowledgeBase(): void {
  beforeAll(async () => {
    if (redis.status !== 'ready') await new Promise((resolve) => redis.once('ready', resolve));
    const result = await rag.ingest(DOCS, { prune: true });
    if (result.failed.length > 0) throw new Error('ingest failed');
  });
  afterAll(async () => {
    redis.disconnect();
    await closeDb();
  });
}

export const freshModels = () => {
  const id = randomUUID().slice(0, 8);
  return { small: `small-${id}`, big: `big-${id}` };
};

export interface PipelineOptions {
  llm: LLMProvider;
  models?: { small: string; big: string };
  /** Default on (exact + semantic). `false`: no cache at all. */
  cache?: false | { semantic?: boolean; threshold?: number };
  limits?: LimitsConfig;
  /** Offer the HR tools (`get_leave_balance` read, `apply_leave` write) to every role. */
  tools?: boolean;
  promptsVersion?: string;
  /** Replace retrieval (a stub with chosen scores). Default: the real one over infra/docs. */
  retrieve?: RagService['retrieve'];
  routerConfig?: RouterConfig;
  /** Default: tracing off. Pass `createInMemoryTelemetry().tracerFor(...)` to read the spans. */
  tracer?: Tracer;
}

export interface Who {
  name?: string;
  email?: string;
}

const connector: McpConnector = {
  listTools: () =>
    Promise.resolve([
      {
        name: 'get_leave_balance',
        description: 'The caller leave balance',
        inputSchema: { type: 'object', properties: {} },
        readOnlyHint: true,
      },
      {
        name: 'get_salary',
        description: 'The salary of an employee',
        inputSchema: {
          type: 'object',
          properties: { employeeEmail: { type: 'string' } },
          required: ['employeeEmail'],
        },
        readOnlyHint: true,
      },
      {
        name: 'apply_leave',
        description: 'Apply for leave',
        inputSchema: {
          type: 'object',
          properties: {
            startDate: { type: 'string' },
            endDate: { type: 'string' },
            type: { type: 'string' },
            reason: { type: 'string' },
          },
          required: ['startDate', 'endDate', 'type', 'reason'],
        },
        readOnlyHint: false,
      },
    ]),
  callTool: () =>
    Promise.resolve({ isError: false, content: [{ type: 'text', text: '{"annual":12}' }] }),
};

export function chunk(score: number, title = 'Leave Policy'): RetrievedChunk {
  return {
    chunkId: randomUUID(),
    documentId: randomUUID(),
    title,
    sourcePath: 'leave-policy.md',
    headingPath: `${title} > Sick leave`,
    content: `${title} > Sick leave\n\nYou get 10 sick leave days per year.`,
    score,
  };
}

export async function buildPipeline(o: PipelineOptions) {
  const models = o.models ?? freshModels();
  const usageRows: LlmCallEntry[] = [];
  const audit = recordingAudit();
  const tools = o.tools
    ? createToolsService({
        servers: [{ name: 'hr', url: 'http://hr.invalid/mcp', audience: 'mcp-hr' }],
        tokens: { forUser: () => Promise.resolve('t'), forService: () => Promise.resolve('t') },
        connector,
        redis,
        logger,
        timeoutMs: 2000,
        outputMaxChars: 4000,
        confirmTtlSeconds: 300,
        retryMs: 60_000,
      })
    : undefined;
  await tools?.start();
  const cacheService =
    o.cache === false
      ? undefined
      : createCacheService({
          db,
          redis,
          embedQuery: (text) => rag.embedQuery(text),
          config: {
            ttlSeconds: 600,
            semanticThreshold: o.cache?.threshold ?? 0.95,
            semanticEnabled: o.cache?.semantic ?? true,
            embeddingIdentity: rag.embeddingIdentity,
          },
          logger,
        });
  const prompts = createPromptsService({
    dir: fileURLToPath(new URL('../prompts/templates', import.meta.url)),
    version: o.promptsVersion ?? 'v3',
  });
  const service = createChatService({
    llm: o.llm,
    providerName: 'fake',
    conversations,
    smallModel: models.small,
    bigModel: models.big,
    routerConfig: o.routerConfig ?? testRouterConfig,
    ...(cacheService
      ? { cache: { service: cacheService, generation: () => rag.generation() } }
      : {}),
    usage: { record: (entry) => Promise.resolve(void usageRows.push(entry)) },
    ...(o.limits ? { limits: createLimitsService({ redis, config: o.limits, logger }) } : {}),
    ...(tools ? { tools } : {}),
    auth: createAuthService({
      rbacFile: fileURLToPath(new URL('../auth/rbac.yaml', import.meta.url)),
    }),
    audit,
    guardrails: testGuardrails(),
    maxToolIterations: 5,
    prompts,
    rag: { retrieve: o.retrieve ?? ((q, opts) => rag.retrieve(q, opts)) },
    persona: { company: 'Acme', assistantName: 'Acme Assistant' },
    contextBudgetTokens: 6000,
    now: () => new Date('2026-12-10T09:30:00Z'),
  });
  const appFor = (userId: string, roles: Role[] = ['employee'], who: Who = {}) => {
    const app = createHttpApp(logger, o.tracer);
    app.use(
      '/chat/*',
      createDevIdentity({
        devUserId: userId,
        devUserName: who.name ?? 'Zaheer Qureshi', // not a common word: a name in an answer makes it uncacheable
        devUserEmail: who.email ?? `${userId}@acme.test`,
        devUserRoles: roles,
      }),
    );
    app.route('/chat', createChatRoutes(service));
    return app;
  };
  /**
   * Put an answer in the cache as if an earlier asker had produced it, under the scope a real asker
   * with these roles would have right now. For tests that need a cache entry the pipeline would not
   * have written itself (a stale one, a poisoned one).
   */
  const plant = async (entry: {
    roles: Role[];
    message: string;
    answer: string;
    language?: string;
    model?: string;
  }) => {
    const stored = await cacheService?.store({
      roles: entry.roles,
      generation: await rag.generation(),
      promptHash: expectedPromptTrace(prompts).hash,
      language: entry.language ?? 'en',
      message: entry.message,
      model: entry.model ?? models.small,
      answer: entry.answer,
      citations: [],
      facts: {
        historyMessages: 0,
        inputDecision: 'allow',
        toolCalls: 0,
        completion: 'completed',
        answer: entry.answer,
        askerIdentifiers: [],
      },
    });
    if (!stored?.cacheable) throw new Error('the planted entry was refused');
  };
  return {
    appFor,
    plant,
    models,
    usageRows,
    audit,
    tools,
    cacheService,
    /** Cache results of the usage rows, in order. */
    cacheResults: () => usageRows.map((r) => r.cacheResult),
    stop: () => tools?.stop(),
  };
}

/** A user id that is also safe as an email local part: hex only, no word an answer could contain. */
export const newUser = () => `u${randomUUID().replaceAll('-', '')}`;
