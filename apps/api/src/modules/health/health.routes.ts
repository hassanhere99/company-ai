import { Hono } from 'hono';
import type { AppEnv } from '../../core/http.js';
import type { HealthService } from './health.service.js';

/**
 * Mounted at /health.
 * - GET /live:  liveness. 200 while the process is serving; never calls a dependency, so an
 *   orchestrator restarting on it cannot restart-loop the API because Redis is down.
 * - GET /ready: readiness. 200 when every dependency is up, 503 otherwise. The body carries only
 *   ok/latency per dependency; error text (hosts, ports, driver messages) goes to the log.
 */
export function createHealthRoutes(service: HealthService): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get('/live', (c) => c.json({ status: 'ok' }));

  routes.get('/ready', async (c) => {
    const report = await service.check();
    const checks: Record<string, { ok: boolean; latencyMs: number }> = {};
    for (const [name, result] of Object.entries(report.checks)) {
      checks[name] = { ok: result.ok, latencyMs: result.latencyMs };
      if (!result.ok) {
        c.get('logger').warn({ dependency: name, error: result.error }, 'readiness check failed');
      }
    }
    return c.json({ status: report.status, checks }, report.status === 'ok' ? 200 : 503);
  });

  return routes;
}
