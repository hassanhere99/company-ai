import { resolve } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { createTokenVerifier, defaultJwksUrl } from '@company-ai/oidc';
import { sql } from 'drizzle-orm';
import type { Config } from './core/config.js';
import { createDb, type Db } from './core/db.js';
import { createHttpApp } from './core/http.js';
import type { Logger } from './core/logger.js';
import { createRedis } from './core/redis.js';
import { createAuditService } from './modules/audit/index.js';
import { createAuthService } from './modules/auth/index.js';
import { createChatRoutes, createChatService } from './modules/chat/index.js';
import { createConversationsService } from './modules/conversations/index.js';
import {
  createGuardrailsService,
  createLlmClassifier,
  type GuardrailsService,
} from './modules/guardrails/index.js';
import { createHealthRoutes, createHealthService } from './modules/health/index.js';
import {
  createDevIdentity,
  createOidcIdentity,
  createTokenExchanger,
} from './modules/identity/index.js';
import { createLlmProvider, type LLMProvider } from './modules/llm/index.js';
import { createPromptsService } from './modules/prompts/index.js';
import { createRagService } from './modules/rag/index.js';
import { createToolsService } from './modules/tools/index.js';
import { createUsageRoutes, createUsageService } from './modules/usage/index.js';

/**
 * The injection checks. The optional LLM classifier is the configured small model; the heuristics
 * need nothing. `logger` is where a classifier failure is reported.
 */
function createGuardrails(
  llm: LLMProvider,
  config: Config,
  logger: Pick<Logger, 'warn'>,
): GuardrailsService {
  return createGuardrailsService({
    thresholds: {
      flagAt: config.GUARDRAILS_FLAG_THRESHOLD,
      blockAt: config.GUARDRAILS_BLOCK_THRESHOLD,
    },
    ...(config.GUARDRAILS_LLM_CLASSIFIER === 'on'
      ? {
          classifier: createLlmClassifier({
            llm,
            model: config.MODEL_SMALL,
            timeoutMs: config.GUARDRAILS_CLASSIFIER_TIMEOUT_MS,
          }),
          classifierMinConfidence: config.GUARDRAILS_CLASSIFIER_MIN_CONFIDENCE,
        }
      : {}),
    logger,
  });
}

/** The knowledge base: shared by the API (retrieval) and the ingest CLI (writing). */
function createRag(db: Db, llm: LLMProvider, config: Config, guardrails: GuardrailsService) {
  return createRagService({
    db,
    llm,
    // Chunks that look like injected instructions are stored but never retrieved.
    scanChunk: (content) => {
      const verdict = guardrails.scanContent(content);
      return {
        quarantine: verdict.decision === 'block',
        reason: verdict.hits.map((h) => h.id).join(','),
      };
    },
    config: {
      model: config.EMBED_MODEL,
      identity: `${config.LLM_PROVIDER}:${config.EMBED_MODEL}`,
      documentPrefix: config.EMBED_DOCUMENT_PREFIX,
      queryPrefix: config.EMBED_QUERY_PREFIX,
      batchSize: config.RAG_EMBED_BATCH_SIZE,
      topK: config.RAG_TOP_K,
      minScore: config.RAG_MIN_SCORE,
      chunkTokens: config.RAG_CHUNK_TOKENS,
      chunkOverlap: config.RAG_CHUNK_OVERLAP,
    },
  });
}

/** Just enough wiring for `pnpm rag:ingest`: a database and the embedding model, no web server. */
export function createIngestApp(config: Config) {
  const { db, close } = createDb(config.DATABASE_URL);
  const llm = createLlmProvider(config);
  // Scanning a chunk is heuristic only: the classifier (and its logger) is never used here.
  const guardrails = createGuardrails(llm, config, { warn: () => undefined });
  return { rag: createRag(db, llm, config, guardrails), close };
}

/** Who is calling: a verified OIDC token, or (dev only) one fixed person. */
function createIdentity(config: Config, logger: Logger) {
  if (config.AUTH_MODE === 'dev') {
    // loadConfig already refuses this; a hand-built Config must not slip past it.
    if (config.NODE_ENV === 'production') {
      throw new Error('AUTH_MODE=dev is not allowed when NODE_ENV=production');
    }
    logger.warn(
      { user: config.DEV_USER_ID },
      'AUTH_MODE=dev: NOT authenticating anyone, every request acts as the dev user',
    );
    return createDevIdentity({
      devUserId: config.DEV_USER_ID,
      devUserName: config.DEV_USER_NAME,
      devUserEmail: config.DEV_USER_EMAIL,
      devUserRoles: config.DEV_USER_ROLES,
    });
  }
  if (!config.OIDC_ISSUER) throw new Error('OIDC_ISSUER is required when AUTH_MODE=oidc');
  return createOidcIdentity({
    verifier: createTokenVerifier({
      issuer: config.OIDC_ISSUER,
      audience: config.OIDC_AUDIENCE,
      jwksUrl: config.OIDC_JWKS_URL ?? defaultJwksUrl(config.OIDC_ISSUER),
    }),
  });
}

/**
 * Composition root. The only place where modules are constructed and wired together.
 * Every other file receives its dependencies as arguments.
 */
export function createApp(
  config: Config,
  logger: Logger,
  /** Tests inject a scripted model; production leaves this empty and gets the configured one. */
  overrides: { llm?: LLMProvider } = {},
) {
  // First, so a refused configuration (dev auth in production) opens no connections.
  const identity = createIdentity(config, logger);
  const { db, close: closeDb } = createDb(config.DATABASE_URL);
  const redis = createRedis(config.REDIS_URL);
  // Without an error listener ioredis would crash the process on connection errors.
  redis.on('error', (err) => logger.warn({ err }, 'redis error'));

  // No MCP_SERVERS = no tools: the chat is then plain retrieval-augmented Q&A, as in layer 3.
  const tools =
    config.MCP_SERVERS.length > 0 && config.OIDC_ISSUER && config.OIDC_CLIENT_SECRET
      ? createToolsService({
          servers: config.MCP_SERVERS,
          // Not the user's token: a token exchanged for each server (ADR 0002).
          tokens: createTokenExchanger({
            tokenUrl:
              config.OIDC_TOKEN_URL ??
              `${config.OIDC_ISSUER.replace(/\/$/, '')}/protocol/openid-connect/token`,
            clientId: config.OIDC_CLIENT_ID,
            clientSecret: config.OIDC_CLIENT_SECRET,
          }),
          redis,
          logger,
          timeoutMs: config.TOOL_TIMEOUT_MS,
          outputMaxChars: config.TOOL_OUTPUT_MAX_CHARS,
          confirmTtlSeconds: config.TOOL_CONFIRM_TTL_SECONDS,
          retryMs: config.MCP_DISCOVERY_RETRY_MS,
        })
      : undefined;

  const health = createHealthService({
    checks: {
      database: async () => void (await db.execute(sql`select 1`)),
      redis: async () => void (await redis.ping()),
      // Per-server status. Safe to show: names and counts only, never URLs.
      ...(tools
        ? {
            mcp: () => {
              const servers = tools.status();
              return Promise.resolve({
                ok: servers.every((s) => s.ok),
                detail: Object.fromEntries(
                  servers.map((s) => [s.name, { ok: s.ok, tools: s.toolCount }]),
                ),
              });
            },
          }
        : {}),
    },
    // Without its tools the API still answers questions: degraded, not down.
    optional: ['mcp'],
  });

  // Reads and validates rbac.yaml now: an unknown tool or role stops startup.
  const auth = createAuthService({ rbacFile: resolve(config.RBAC_FILE) });
  const audit = createAuditService({ db, logger });
  const usage = createUsageService({ db, logger });
  const conversations = createConversationsService({ db });
  const llm = overrides.llm ?? createLlmProvider(config);
  const guardrails = createGuardrails(llm, config, logger);
  const rag = createRag(db, llm, config, guardrails);
  // Reads and validates the template now: a missing or broken file stops startup.
  const prompts = createPromptsService({
    dir: resolve(config.PROMPTS_DIR),
    version: config.SYSTEM_PROMPT_VERSION,
  });
  const chat = createChatService({
    llm,
    conversations,
    model: config.MODEL_SMALL,
    toolModel: config.MODEL_BIG,
    tools,
    auth,
    audit,
    guardrails,
    maxToolIterations: config.TOOL_MAX_ITERATIONS,
    prompts,
    rag,
    persona: { company: config.COMPANY_NAME, assistantName: config.ASSISTANT_NAME },
    contextBudgetTokens: config.CONTEXT_BUDGET_TOKENS,
  });

  const app = createHttpApp(logger);
  app.route('/health', createHealthRoutes(health));
  app.use('/chat/*', identity);
  app.route('/chat', createChatRoutes(chat));
  // Who spent what. The route itself refuses anyone who is not an admin.
  app.use('/admin/*', identity);
  app.route('/admin/usage', createUsageRoutes(usage));
  // Last, so it can never shadow an API route. Serves apps/web (index.html at /).
  if (config.WEB_DIR) app.use('/*', serveStatic({ root: resolve(config.WEB_DIR) }));

  return {
    app,
    /** Discover the MCP tools. A server that is down is logged and retried; it never fails startup. */
    async start() {
      await tools?.start();
    },
    async close() {
      tools?.stop();
      redis.disconnect();
      await closeDb();
    },
  };
}
