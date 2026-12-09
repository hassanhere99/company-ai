import type { Check, DependencyStatus, HealthReport } from './health.types.js';

export interface HealthService {
  check(): Promise<HealthReport>;
}

export interface HealthServiceDeps {
  checks: Record<string, Check>;
  timeoutMs?: number;
  /**
   * Checks whose failure only DEGRADES the service (the API still works without them), such as the
   * MCP tool servers. A failing optional check gives `status: "degraded"` instead of `"down"`.
   */
  optional?: string[];
}

export function createHealthService({
  checks,
  timeoutMs = 2000,
  optional = [],
}: HealthServiceDeps): HealthService {
  async function probe(run: Check): Promise<DependencyStatus> {
    const start = performance.now();
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
        }),
      ]);
      return {
        ok: result?.ok ?? true,
        latencyMs: Math.round(performance.now() - start),
        ...(result?.detail ? { detail: result.detail } : {}),
        ...(result && !result.ok ? { error: 'reported not ok' } : {}),
      };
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
      const failed = entries.filter(([, status]) => !status.ok).map(([name]) => name);
      const status =
        failed.length === 0
          ? 'ok'
          : failed.every((n) => optional.includes(n))
            ? 'degraded'
            : 'down';
      return { status, checks: results };
    },
  };
}
