import { Hono } from 'hono';
import { z } from 'zod';
import { AppError } from '../../core/errors.js';
import type { AppEnv } from '../../core/http.js';
import { getCurrentUser } from '../identity/index.js';
import type { UsageService } from './usage.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_WINDOW_MS = 92 * DAY_MS;

const QuerySchema = z.object({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});

/**
 * Mounted at /admin/usage. Only an `admin` (from the verified token, via `identity`) may read it:
 * it shows how much every person's questions cost.
 * - `GET /admin/usage/summary?from=&to=` (ISO times, default the last 24 hours, at most 92 days).
 */
export function createUsageRoutes(
  service: UsageService,
  now: () => Date = () => new Date(),
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get('/summary', async (c) => {
    const user = getCurrentUser(c);
    if (!user.roles.includes('admin')) throw AppError.forbidden('Administrators only');

    const query = QuerySchema.safeParse(c.req.query());
    if (!query.success) {
      throw AppError.badRequest(
        'Invalid query: from and to must be ISO date-times',
        query.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }
    // "Now" rounded up to the next second: Postgres stamps rows to the microsecond, a Date only to the
    // millisecond, so a row written in this very millisecond would otherwise fall outside the window.
    const to = query.data.to
      ? new Date(query.data.to)
      : new Date(Math.ceil(now().getTime() / 1000) * 1000);
    const from = query.data.from ? new Date(query.data.from) : new Date(to.getTime() - DAY_MS);
    if (from >= to) throw AppError.badRequest('from must be before to');
    if (to.getTime() - from.getTime() > MAX_WINDOW_MS) {
      throw AppError.badRequest('The window may be at most 92 days');
    }
    return c.json(await service.summary({ from, to }));
  });

  return routes;
}
