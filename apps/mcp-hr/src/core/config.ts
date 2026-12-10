import { telemetryEnvShape, telemetryProblems } from '@company-ai/telemetry';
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
    /** The identity provider that issues the tokens this server accepts (same value as the API). */
    OIDC_ISSUER: z.url({
      error: 'OIDC_ISSUER is required, e.g. http://localhost:8080/realms/acme',
    }),
    /** Where the provider publishes its keys. Default: Keycloak's path under the issuer. */
    OIDC_JWKS_URL: z.url().optional(),
    /** The `aud` a token must carry to be accepted here: this server's own name. */
    MCP_HR_AUDIENCE: z.string().min(1).default('mcp-hr'),
    /** Insert the demo employees at startup (safe to repeat). Default: on, except in production. */
    SEED_DEMO_DATA: z.enum(['true', 'false']).optional(),
    /** Tracing: OTEL_ENABLED, OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_CAPTURE_CONTENT (see @company-ai/telemetry). */
    ...telemetryEnvShape,
  })
  .superRefine((env, ctx) => {
    for (const message of telemetryProblems(env)) {
      ctx.addIssue({ code: 'custom', path: ['OTEL_CAPTURE_CONTENT'], message });
    }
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
