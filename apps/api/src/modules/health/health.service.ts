import type { Check, DependencyStatus, HealthReport } from './health.types.js';

export interface HealthService {
  check(): Promise<HealthReport>;
}

export interface HealthServiceDeps {
  checks: Record<string, Check>;
  timeoutMs?: number;
}

export function createHealthService({
  checks,
  timeoutMs = 2000,
}: HealthServiceDeps): HealthService {
  async function probe(run: Check): Promise<DependencyStatus> {
    const start = performance.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
      return { ok: true, latencyMs: Math.round(performance.now() - start) };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - start),
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async check() {
      const entries = await Promise.all(
        Object.entries(checks).map(async ([name, run]) => [name, await probe(run)] as const),
      );
      const results = Object.fromEntries(entries);
      const allOk = entries.every(([, status]) => status.ok);
      return { status: allOk ? 'ok' : 'down', checks: results };
    },
  };
}
