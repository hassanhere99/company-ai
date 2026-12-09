import { z } from 'zod';

export const DependencyStatusSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number(),
  error: z.string().optional(),
});

export const HealthReportSchema = z.object({
  status: z.enum(['ok', 'down']),
  checks: z.record(z.string(), DependencyStatusSchema),
});

export type DependencyStatus = z.infer<typeof DependencyStatusSchema>;
export type HealthReport = z.infer<typeof HealthReportSchema>;

/** A dependency probe: resolves if healthy, rejects if not. */
export type Check = () => Promise<void>;
