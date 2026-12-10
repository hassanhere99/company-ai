import { z } from 'zod';

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    /** Named for this server so `pnpm dev` can run all MCP servers from one .env file. */
    MCP_HR_PORT: z.coerce.number().int().min(0).max(65535).default(3101),
    DATABASE_URL: z
      .string({ error: 'DATABASE_URL is required' })
      .regex(/^postgres(ql)?:\/\//, 'must start with postgres:// or postgresql://'),
    /** Shared with the API. INSECURE placeholder until layer 5 (see mcp-kit/src/auth.ts). */
    MCP_SERVICE_TOKEN: z
      .string({ error: 'MCP_SERVICE_TOKEN is required' })
      .min(16, 'must be at least 16 characters'),
    /** Insert the demo employees at startup (safe to repeat). Default: on, except in production. */
    SEED_DEMO_DATA: z.enum(['true', 'false']).optional(),
  })
  .transform((env) => ({
    ...env,
    SEED_DEMO_DATA:
      (env.SEED_DEMO_DATA ?? (env.NODE_ENV === 'production' ? 'false' : 'true')) === 'true',
  }));

export type Config = z.infer<typeof EnvSchema>;

/** Parse the environment; one Error listing every problem. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map(
      (i) => `  - ${i.path.join('.') || 'env'}: ${i.message}`,
    );
    throw new Error(`Invalid environment configuration:\n${problems.join('\n')}`);
  }
  return result.data;
}
