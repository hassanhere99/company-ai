import { RoleSchema } from '@company-ai/contracts';
import { telemetryEnvShape, telemetryProblems } from '@company-ai/telemetry';
import { z } from 'zod';
import { MODEL_LOCK } from './model-lock.js';

/**
 * Our token count is chars / 4, which is too low for Urdu script. So the prompt budget may only use
 * this share of the room left for the prompt (num_ctx minus the answer cap).
 */
export const CONTEXT_SAFETY_MARGIN = 0.85;

/** `name` becomes the prefix of the tool names the model sees, so it must be a plain word. */
const McpServerSchema = z
  .object({
    name: z
      .string()
      .regex(/^[a-z][a-z0-9_-]{0,31}$/, 'name must be lower-case letters, digits, - or _'),
    url: z.url(),
    /**
     * The `aud` of the token this server accepts: the name the identity provider knows it by.
     * Default `mcp-<name>`. The API exchanges the user's token for one with exactly this audience.
     */
    audience: z.string().min(1).optional(),
  })
  .transform((s) => ({ ...s, audience: s.audience ?? `mcp-${s.name}` }));
export type McpServerConfig = z.infer<typeof McpServerSchema>;

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    DATABASE_URL: z
      .string({
        error: 'DATABASE_URL is required, e.g. postgres://user:pass@localhost:5432/company_ai',
      })
      .regex(/^postgres(ql)?:\/\//, 'must start with postgres:// or postgresql://'),
    REDIS_URL: z
      .string({ error: 'REDIS_URL is required, e.g. redis://localhost:6379' })
      .regex(/^rediss?:\/\//, 'must start with redis:// or rediss://'),
    LLM_PROVIDER: z.enum(['ollama', 'fake']).default('ollama'),
    OLLAMA_URL: z.url().default('http://localhost:11434'),
    MODEL_SMALL: z.string().min(1).default(MODEL_LOCK.models.MODEL_SMALL),
    MODEL_BIG: z.string().min(1).default(MODEL_LOCK.models.MODEL_BIG),
    /** Upper bound for one model call, including streaming the answer. CPU-only laptops are slow. */
    /** Context window Ollama is told to use (`options.num_ctx`). Ollama's own default is much smaller. */
    OLLAMA_NUM_CTX: z.coerce.number().int().positive().default(8192),
    /** Cap on the answer length (`options.num_predict`). */
    LLM_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(1024),
    /** Upper bound for one model call, including streaming the answer. CPU-only laptops are slow. */
    LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
    /**
     * How callers are identified. `oidc`: a bearer access token verified against the identity
     * provider (Keycloak). `dev`: every request acts as the `DEV_USER_*` person, no login, so a
     * laptop without Keycloak still works. Refused when NODE_ENV=production.
     */
    AUTH_MODE: z.enum(['oidc', 'dev']).default('oidc'),
    /** The identity provider's issuer URL, e.g. http://localhost:8080/realms/acme. */
    OIDC_ISSUER: z.url().optional(),
    /** The `aud` an access token must carry to be accepted by this API. */
    OIDC_AUDIENCE: z.string().min(1).default('company-ai-api'),
    /** Where the provider publishes its keys. Default: Keycloak's path under the issuer. */
    OIDC_JWKS_URL: z.url().optional(),
    /** The provider's token endpoint, for the token exchange. Default: Keycloak's path under the issuer. */
    OIDC_TOKEN_URL: z.url().optional(),
    /** The confidential client this API is, and its secret (needed when MCP_SERVERS is not empty). */
    OIDC_CLIENT_ID: z.string().min(1).default('company-ai-api'),
    OIDC_CLIENT_SECRET: z.string().min(1).optional(),
    /** Dev mode only (AUTH_MODE=dev): every request acts as this user. */
    DEV_USER_ID: z.string().min(1).default('dev-user'),
    /** Roles of the dev-mode user, comma separated. All of them by default so every document is visible. */
    DEV_USER_ROLES: z
      .string()
      .default('intern,employee,hr,admin')
      .transform((v) =>
        v
          .split(',')
          .map((r) => r.trim())
          .filter(Boolean),
      )
      .pipe(z.array(RoleSchema).min(1)),
    /**
     * Work email of the dev-mode user. The MCP servers identify a person by it (the API sends it
     * as `X-User-Email`), so it must match a seeded employee. Lower-cased and validated here, the
     * trust boundary, so it is safe to put in a header.
     */
    DEV_USER_EMAIL: z
      .email()
      .transform((e) => e.toLowerCase())
      .default('dev.user@acme.test'),
    /** Display name of the dev-mode user; the system prompt greets them by it. */
    DEV_USER_NAME: z.string().min(1).default('Dev User'),
    /** The company the assistant works for. Fills `{{company}}` in the system prompt. */
    COMPANY_NAME: z.string().min(1).default('Acme'),
    /** The assistant's own name. Fills `{{assistantName}}` in the system prompt. */
    ASSISTANT_NAME: z.string().min(1).default('Acme Assistant'),
    /** Which `system.<version>.md` template is active. Letters, digits, dot, dash, underscore. */
    SYSTEM_PROMPT_VERSION: z
      .string()
      .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'must be a plain version name such as v1')
      .default(MODEL_LOCK.prompts.SYSTEM_PROMPT_VERSION),
    /** Folder holding the prompt templates, relative to where the API runs (apps/api). */
    PROMPTS_DIR: z.string().min(1).default('src/modules/prompts/templates'),
    /** Estimated tokens allowed for system prompt plus history plus the new message. */
    CONTEXT_BUDGET_TOKENS: z.coerce.number().int().positive().default(6000),
    /** Embedding model. Its vectors are only comparable with vectors from the same model. */
    EMBED_MODEL: z.string().min(1).default(MODEL_LOCK.models.EMBED_MODEL),
    /**
     * Task prefixes some embedding models need. nomic-embed-text was trained with them: without
     * "search_document: " on chunks and "search_query: " on questions, retrieval quality drops a
     * lot. A model that needs none gets an empty string. Keep the trailing space (quote the value
     * in .env).
     */
    EMBED_DOCUMENT_PREFIX: z.string().default(MODEL_LOCK.models.EMBED_DOCUMENT_PREFIX),
    EMBED_QUERY_PREFIX: z.string().default(MODEL_LOCK.models.EMBED_QUERY_PREFIX),
    /** Context window for embedding calls (`options.num_ctx`). nomic-embed-text supports up to 8192. */
    OLLAMA_EMBED_NUM_CTX: z.coerce.number().int().positive().default(2048),
    /** Texts per embedding request while ingesting. */
    RAG_EMBED_BATCH_SIZE: z.coerce.number().int().min(1).max(256).default(16),
    /** How many chunks retrieval returns at most. */
    RAG_TOP_K: z.coerce.number().int().min(1).max(50).default(4),
    /** Chunks with cosine similarity below this are dropped. Tune it per embedding model. */
    RAG_MIN_SCORE: z.coerce.number().min(0).max(1).default(MODEL_LOCK.retrieval.RAG_MIN_SCORE),
    /** Target chunk size in estimated tokens (see core/tokens.ts). */
    RAG_CHUNK_TOKENS: z.coerce.number().int().min(50).max(1000).default(500),
    /** Share of a chunk repeated at the start of the next one (same section only). */
    RAG_CHUNK_OVERLAP: z.coerce.number().min(0).max(0.5).default(0.15),
    /**
     * The MCP tool servers, as JSON: `[{"name":"hr","url":"http://localhost:3101/mcp"}]`. Tools are
     * shown to the model as `<name>.<tool>`. Empty (the default) means no tools at all.
     */
    MCP_SERVERS: z
      .string()
      .default('[]')
      .transform((raw, ctx) => {
        try {
          return JSON.parse(raw) as unknown;
        } catch {
          ctx.addIssue({
            code: 'custom',
            message: 'must be valid JSON, e.g. [{"name":"hr","url":"http://localhost:3101/mcp"}]',
          });
          return z.NEVER;
        }
      })
      .pipe(z.array(McpServerSchema))
      .refine(
        (servers) => new Set(servers.map((s) => s.name)).size === servers.length,
        'server names must be unique',
      ),
    /** How many model calls one question may use while it keeps asking for tools. */
    TOOL_MAX_ITERATIONS: z.coerce.number().int().min(1).max(10).default(5),
    /** Longest one tool call may take; slower ones are cut off and the model is told. */
    TOOL_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
    /** Tool output sent to the model is cut to this many characters (with a marker). */
    TOOL_OUTPUT_MAX_CHARS: z.coerce.number().int().min(200).default(4000),
    /** How long a human has to approve a write action. */
    TOOL_CONFIRM_TTL_SECONDS: z.coerce.number().int().min(1).default(300),
    /** Wait between attempts to reach an MCP server that was down. */
    MCP_DISCOVERY_RETRY_MS: z.coerce.number().int().min(100).default(15_000),
    /**
     * Layer 6, injection scoring. A text's score is the sum of the weights of the rules it matches
     * (see modules/guardrails/guardrails.rules.ts). At or above the flag threshold the message goes
     * through with a hardening reminder in the system prompt; at or above the block threshold the
     * model is never called and the user gets a refusal. Lower = stricter (more false positives).
     */
    GUARDRAILS_FLAG_THRESHOLD: z.coerce.number().int().min(1).default(4),
    GUARDRAILS_BLOCK_THRESHOLD: z.coerce.number().int().min(2).default(8),
    /**
     * Optional second opinion from the small model (structured output). Off by default and in tests.
     * Never blocks a chat when it fails: it fails open to the heuristic result.
     */
    GUARDRAILS_LLM_CLASSIFIER: z.enum(['off', 'on']).default('off'),
    /** Longest the classifier may take per message before the heuristic result is used. */
    GUARDRAILS_CLASSIFIER_TIMEOUT_MS: z.coerce.number().int().positive().default(3000),
    /** How sure the classifier must say it is before it moves a decision one step. */
    GUARDRAILS_CLASSIFIER_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.8),
    /**
     * Layer 7, the answer cache. Off: every question goes to a model. The exact cache (Redis) is keyed by
     * who may see the answer plus the normalised question; the semantic cache (pgvector) also answers a
     * question that MEANS the same, if its embedding is at least CACHE_SEMANTIC_THRESHOLD similar (cosine).
     */
    CACHE_ENABLED: z.enum(['on', 'off']).default('on'),
    /** How long a cached answer lives. Re-ingesting documents invalidates entries sooner (generation). */
    CACHE_TTL_SECONDS: z.coerce.number().int().min(1).default(3600),
    CACHE_SEMANTIC: z.enum(['on', 'off']).default('on'),
    /** Lower = more hits and more wrong ones ("sick leave" vs "casual leave" are close). See docs/LAYER-7.md. */
    CACHE_SEMANTIC_THRESHOLD: z.coerce
      .number()
      .min(0.5)
      .max(1)
      .default(MODEL_LOCK.cache.CACHE_SEMANTIC_THRESHOLD),
    /** How often expired semantic rows are deleted. */
    CACHE_SWEEP_INTERVAL_SECONDS: z.coerce.number().int().min(1).default(300),
    /**
     * Layer 7, the router: which model answers. A best chunk at or above ROUTER_STRONG_SCORE is strong
     * context. Longer messages and conversations, and more than ROUTER_MAX_CHUNKS_FOR_SMALL relevant
     * chunks, go to MODEL_BIG.
     */
    ROUTER_STRONG_SCORE: z.coerce
      .number()
      .min(0)
      .max(1)
      .default(MODEL_LOCK.router.ROUTER_STRONG_SCORE),
    ROUTER_LONG_MESSAGE_CHARS: z.coerce
      .number()
      .int()
      .min(1)
      .default(MODEL_LOCK.router.ROUTER_LONG_MESSAGE_CHARS),
    ROUTER_LONG_CONVERSATION_MESSAGES: z.coerce
      .number()
      .int()
      .min(1)
      .default(MODEL_LOCK.router.ROUTER_LONG_CONVERSATION_MESSAGES),
    ROUTER_MAX_CHUNKS_FOR_SMALL: z.coerce
      .number()
      .int()
      .min(1)
      .default(MODEL_LOCK.router.ROUTER_MAX_CHUNKS_FOR_SMALL),
    /** Layer 7, limits per user: requests per minute (a token bucket), model tokens per UTC day. */
    RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(20),
    RATE_LIMIT_DAILY_TOKENS: z.coerce.number().int().min(1).default(200_000),
    /**
     * How long a conversation stays locked without a heartbeat. A turn extends the lock while it runs;
     * the TTL only matters when the process dies mid-turn.
     */
    CONVERSATION_LOCK_TTL_SECONDS: z.coerce.number().int().min(1).default(60),
    /** Which tools each role is shown to the model; validated at startup. Relative to apps/api. */
    RBAC_FILE: z.string().min(1).default('src/modules/auth/rbac.yaml'),
    /** Directory of static files served at `/` (the chat page). Unset = serve nothing. */
    WEB_DIR: z.string().min(1).optional(),
    /** The public client the chat page logs in with. Served to the page at `/config.js` with OIDC_ISSUER. */
    OIDC_WEB_CLIENT_ID: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,100}$/, 'must be a plain client id such as company-ai-web')
      .default('company-ai-web'),
    /**
     * Layer 8, tracing. OTEL_ENABLED, OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_CAPTURE_CONTENT (see
     * `@company-ai/telemetry`), plus where the Jaeger UI is, so the admin trace endpoint can link to a
     * trace.
     */
    ...telemetryEnvShape,
    JAEGER_UI_URL: z.url().default('http://localhost:16686'),
  })
  .superRefine((env, ctx) => {
    for (const message of telemetryProblems(env)) {
      ctx.addIssue({ code: 'custom', path: ['OTEL_CAPTURE_CONTENT'], message });
    }
    // Dev mode trusts everyone. It must never be reachable in production, even by a typo.
    if (env.AUTH_MODE === 'dev' && env.NODE_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_MODE'],
        message:
          'AUTH_MODE=dev is not allowed when NODE_ENV=production (it skips authentication). Use AUTH_MODE=oidc.',
      });
    }
    if (env.AUTH_MODE === 'oidc' && !env.OIDC_ISSUER) {
      ctx.addIssue({
        code: 'custom',
        path: ['OIDC_ISSUER'],
        message:
          'is required when AUTH_MODE=oidc, e.g. http://localhost:8080/realms/acme (or set AUTH_MODE=dev for local work without Keycloak)',
      });
    }
    if (env.MCP_SERVERS.length > 0) {
      // The MCP servers only accept tokens made for them, which the API gets by exchanging the
      // user's own token (ADR 0002). Dev mode has no user token to exchange.
      if (env.AUTH_MODE === 'dev') {
        ctx.addIssue({
          code: 'custom',
          path: ['MCP_SERVERS'],
          message:
            'needs AUTH_MODE=oidc: the MCP servers verify the user token, and dev mode has none. Use no MCP_SERVERS in dev mode.',
        });
      }
      if (!env.OIDC_CLIENT_SECRET) {
        ctx.addIssue({
          code: 'custom',
          path: ['OIDC_CLIENT_SECRET'],
          message:
            'is required when MCP_SERVERS is not empty (the API exchanges tokens as the confidential client company-ai-api)',
        });
      }
    }
    if (env.GUARDRAILS_BLOCK_THRESHOLD <= env.GUARDRAILS_FLAG_THRESHOLD) {
      ctx.addIssue({
        code: 'custom',
        path: ['GUARDRAILS_BLOCK_THRESHOLD'],
        message: `must be higher than GUARDRAILS_FLAG_THRESHOLD (${env.GUARDRAILS_FLAG_THRESHOLD}): a message is flagged before it is blocked`,
      });
    }
    // Ollama silently cuts the FRONT of an oversized prompt, which would drop the system prompt.
    const room = Math.floor(
      (env.OLLAMA_NUM_CTX - env.LLM_MAX_OUTPUT_TOKENS) * CONTEXT_SAFETY_MARGIN,
    );
    if (env.CONTEXT_BUDGET_TOKENS > room) {
      ctx.addIssue({
        code: 'custom',
        path: ['CONTEXT_BUDGET_TOKENS'],
        message:
          `${env.CONTEXT_BUDGET_TOKENS} is too large: it must be at most ${room} ` +
          `(= (OLLAMA_NUM_CTX ${env.OLLAMA_NUM_CTX} - LLM_MAX_OUTPUT_TOKENS ${env.LLM_MAX_OUTPUT_TOKENS}) x ${CONTEXT_SAFETY_MARGIN}). ` +
          'Lower CONTEXT_BUDGET_TOKENS or raise OLLAMA_NUM_CTX, otherwise Ollama would silently drop the start of the prompt, including the system prompt.',
      });
    }
  });

export type Config = z.infer<typeof EnvSchema>;

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/** Parse and validate environment variables. Throws ConfigError listing every problem at once. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((i) => `${i.path.join('.') || 'env'}: ${i.message}`),
    );
  }
  return result.data;
}
