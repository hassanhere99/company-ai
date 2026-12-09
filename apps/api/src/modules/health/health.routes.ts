import { Hono } from 'hono';
import type { AppEnv } from '../../core/http.js';
import type { HealthService } from './health.service.js';

/** GET / (mounted at /health): 200 when every dependency is up, 503 with details otherwise. */
export function createHealthRoutes(service: HealthService): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.get('/', async (c) => {
    const report = await service.check();
    return c.json(report, report.status === 'ok' ? 200 : 503);
  });
  return routes;
}
