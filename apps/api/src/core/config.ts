import { z } from 'zod';

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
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
  MODEL_SMALL: z.string().min(1).default('qwen2.5:1.5b'),
  MODEL_BIG: z.string().min(1).default('qwen2.5:7b'),
  /** Upper bound for one model call, including streaming the answer. CPU-only laptops are slow. */
  LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  /** Placeholder identity until auth lands (layer 5): every request acts as this user. */
  DEV_USER_ID: z.string().min(1).default('dev-user'),
  /** Display name of the placeholder user; the system prompt greets them by it. */
  DEV_USER_NAME: z.string().min(1).default('Dev User'),
  /** The company the assistant works for. Fills `{{company}}` in the system prompt. */
  COMPANY_NAME: z.string().min(1).default('Acme'),
  /** The assistant's own name. Fills `{{assistantName}}` in the system prompt. */
  ASSISTANT_NAME: z.string().min(1).default('Acme Assistant'),
  /** Which `system.<version>.md` template is active. Letters, digits, dot, dash, underscore. */
  SYSTEM_PROMPT_VERSION: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'must be a plain version name such as v1')
    .default('v1'),
  /** Folder holding the prompt templates, relative to where the API runs (apps/api). */
  PROMPTS_DIR: z.string().min(1).default('src/modules/prompts/templates'),
  /** Estimated tokens allowed for system prompt plus history plus the new message. */
  CONTEXT_BUDGET_TOKENS: z.coerce.number().int().positive().default(6000),
  /** Directory of static files served at `/` (the chat page). Unset = serve nothing. */
  WEB_DIR: z.string().min(1).optional(),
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
