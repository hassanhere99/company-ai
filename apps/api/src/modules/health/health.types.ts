import { z } from 'zod';

export const DependencyStatusSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number(),
  error: z.string().optional(),
  /** Extra facts a probe chose to report, e.g. the status of each MCP server. */
  detail: z.record(z.string(), z.unknown()).optional(),
});

export const HealthReportSchema = z.object({
  status: z.enum(['ok', 'degraded', 'down']),
  checks: z.record(z.string(), DependencyStatusSchema),
});

export type DependencyStatus = z.infer<typeof DependencyStatusSchema>;
export type HealthReport = z.infer<typeof HealthReportSchema>;

/** A probe that can report more than pass/fail. `ok: false` counts as a failure, like a rejection. */
export interface CheckResult {
  ok: boolean;
  detail?: Record<string, unknown>;
}

/** A dependency probe: resolves if healthy, rejects if not, or resolves a `CheckResult`. */
export type Check = () => Promise<void | CheckResult>;
