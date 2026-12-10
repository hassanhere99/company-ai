import { resolve } from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { createTokenVerifier, defaultJwksUrl } from '@company-ai/oidc';
import { sql } from 'drizzle-orm';
import type { Config } from './core/config.js';
import { createDb, type Db } from './core/db.js';
import { createHttpApp } from './core/http.js';
import type { Logger } from './core/logger.js';
import { createRedis } from './core/redis.js';
import { createApiTracer, type Tracer } from './core/telemetry.js';
import { createAuditService } from './modules/audit/index.js';
import { createAuthService } from './modules/auth/index.js';
import { createCacheService } from './modules/cache/index.js';
import { createChatRoutes, createChatService } from './modules/chat/index.js';
import { createConversationsService } from './modules/conversations/index.js';
import {
  createGuardrailsService,
  createLlmClassifier,
  type GuardrailsService,
} from './modules/guardrails/index.js';
import { createLimitsService } from './modules/limits/index.js';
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
import { createTracesRoutes, createTracesService } from './modules/traces/index.js';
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
/** The dev realm, used by the page when the API itself runs without OIDC (AUTH_MODE=dev). */
const DEV_ISSUER = 'http://localhost:8080/realms/acme';

/**
 * The module the chat page imports as `./config.js`. Values are JSON-encoded, and `<`, `>`, `&` and the
 * line separators are escaped as well, so no value can break out of the string or a surrounding script tag.
 */
export function webConfigScript(issuer: string | undefined, clientId: string): string {
  const json = JSON.stringify({ issuer: issuer ?? DEV_ISSUER, clientId })
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `export const config = ${json};\n`;
}

export function createApp(
  config: Config,
  logger: Logger,
  /**
   * Tests inject a scripted model and an in-memory tracer; production leaves this empty and gets the
   * configured model and the OTLP tracer (or none, with OTEL_ENABLED=false).
   */
  overrides: { llm?: LLMProvider; tracer?: Tracer } = {},
) {
  // First, so a refused configuration (dev auth in production) opens no connections.
  const identity = createIdentity(config, logger);
  // A tracer handed in by a test belongs to the test: only a tracer made here is shut down here.
  const tracer = overrides.tracer ?? createApiTracer(config);
  const ownsTracer = overrides.tracer === undefined;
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
  // Answers remembered per scope (roles, knowledge-base generation, prompt, language, model).
  const cache =
    config.CACHE_ENABLED === 'on'
      ? createCacheService({
          db,
          redis,
          embedQuery: (text) => rag.embedQuery(text),
          config: {
            ttlSeconds: config.CACHE_TTL_SECONDS,
            semanticThreshold: config.CACHE_SEMANTIC_THRESHOLD,
            semanticEnabled: config.CACHE_SEMANTIC === 'on',
            embeddingIdentity: rag.embeddingIdentity,
          },
          logger,
        })
      : undefined;
  const limits = createLimitsService({
    redis,
    config: {
      requestsPerMinute: config.RATE_LIMIT_PER_MINUTE,
      dailyTokens: config.RATE_LIMIT_DAILY_TOKENS,
      lockTtlMs: config.CONVERSATION_LOCK_TTL_SECONDS * 1000,
    },
    logger,
  });
  const chat = createChatService({
    llm,
    providerName: config.LLM_PROVIDER,
    conversations,
    smallModel: config.MODEL_SMALL,
    bigModel: config.MODEL_BIG,
    routerConfig: {
      strongScore: config.ROUTER_STRONG_SCORE,
      longMessageChars: config.ROUTER_LONG_MESSAGE_CHARS,
      longConversationMessages: config.ROUTER_LONG_CONVERSATION_MESSAGES,
      maxChunksForSmall: config.ROUTER_MAX_CHUNKS_FOR_SMALL,
    },
    ...(cache ? { cache: { service: cache, generation: () => rag.generation() } } : {}),
    usage,
    limits,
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

  let sweeper: NodeJS.Timeout | undefined;

  const app = createHttpApp(logger, tracer);
  app.route('/health', createHealthRoutes(health));
  app.use('/chat/*', identity);
  app.route('/chat', createChatRoutes(chat));
  // Who spent what. The route itself refuses anyone who is not an admin.
  app.use('/admin/*', identity);
  app.route('/admin/usage', createUsageRoutes(usage));
  // "Why did it say that?": the model, prompt, sources, decisions and trace behind one stored message.
  app.route(
    '/admin/messages',
    createTracesRoutes(
      createTracesService({
        conversations,
        usage,
        audit,
        rag,
        jaegerUiUrl: config.JAEGER_UI_URL,
      }),
    ),
  );
  if (config.WEB_DIR) {
    // Where the page logs in, from configuration: no source file to edit before building an image.
    // Not a secret (a public client). Registered before the static handler so no file can shadow it.
    app.get('/config.js', (c) =>
      c.body(webConfigScript(config.OIDC_ISSUER, config.OIDC_WEB_CLIENT_ID), 200, {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
      }),
    );
    // Last, so it can never shadow an API route. Serves apps/web (index.html at /).
    app.use('/*', serveStatic({ root: resolve(config.WEB_DIR) }));
  }

  return {
    app,
    /** Discover the MCP tools. A server that is down is logged and retried; it never fails startup. */
    async start() {
      await tools?.start();
      // Expired semantic rows are ignored by lookups anyway; this only keeps the table small.
      if (cache) {
        sweeper = setInterval(() => {
          cache.sweep().then(
            (n) => n > 0 && logger.info({ deleted: n }, 'expired semantic cache rows deleted'),
            (err: unknown) => logger.warn({ err }, 'semantic cache sweep failed'),
          );
        }, config.CACHE_SWEEP_INTERVAL_SECONDS * 1000);
        sweeper.unref();
      }
    },
    async close() {
      if (sweeper) clearInterval(sweeper);
      tools?.stop();
      // Last spans out before the process goes: the batch exporter holds up to a few seconds of them.
      if (ownsTracer) {
        await tracer
          .shutdown()
          .catch((err: unknown) => logger.warn({ err }, 'tracer shutdown failed'));
      }
      redis.disconnect();
      await closeDb();
    },
  };
}
