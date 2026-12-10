import { z } from 'zod';

export const CACHE_RESULTS = ['miss', 'exact', 'semantic', 'skipped'] as const;
export const CALL_OUTCOMES = ['ok', 'refusal', 'empty', 'error'] as const;

export const LlmCallEntrySchema = z.object({
  requestId: z.string().min(1),
  userSub: z.string().min(1),
  conversationId: z.uuid().optional(),
  model: z.string().min(1),
  route: z.enum(['small', 'big']).optional(),
  reason: z.string().min(1).max(100),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  latencyMs: z.number().int().nonnegative(),
  cacheResult: z.enum(CACHE_RESULTS),
  escalated: z.boolean().default(false),
  outcome: z.enum(CALL_OUTCOMES).default('ok'),
  /** The trace id of the request (the same as `X-Trace-Id`). */
  traceId: z
    .string()
    .regex(/^[0-9a-f]{32}$/)
    .optional(),
});
export type LlmCallEntry = z.input<typeof LlmCallEntrySchema>;

/** One stored row, as the trace lookup shows it. */
export interface LlmCallRecord {
  model: string;
  route: string | null;
  reason: string;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  cacheResult: string;
  escalated: boolean;
  outcome: string;
}

export interface ModelUsage {
  model: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
}

export interface UsageSummary {
  from: string;
  to: string;
  /** Distinct requests that wrote at least one row. */
  requests: number;
  /** Rows that are real model calls (not cache hits), escalation retries included. */
  modelCalls: number;
  cache: {
    exact: number;
    semantic: number;
    /** Requests that consulted the cache and found nothing. */
    misses: number;
    /** (exact + semantic) / (exact + semantic + misses); 0 when the cache was never consulted. */
    hitRate: number;
  };
  /** Model calls made because the small model's answer failed. */
  escalations: number;
  /** Model calls and tokens per model. Cache hits cost no tokens and are not in here. */
  byModel: ModelUsage[];
}
