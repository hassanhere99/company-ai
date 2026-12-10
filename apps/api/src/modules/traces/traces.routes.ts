import { Hono } from 'hono';
import { z } from 'zod';
import { AppError } from '../../core/errors.js';
import type { AppEnv } from '../../core/http.js';
import { getCurrentUser } from '../identity/index.js';
import type { TracesService } from './traces.service.js';

const IdSchema = z.uuid();

/**
 * Mounted at /admin/messages. Administrators only (from the verified token): the answer names models,
 * prompts, other people's tool decisions and links to their traces.
 * - `GET /admin/messages/:id/trace`: model, route, prompt version and hash, cache result, citations,
 *   tool calls, audit rows and the Jaeger link of the request that stored the message.
 */
export function createTracesRoutes(service: TracesService): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get('/:id/trace', async (c) => {
    if (!getCurrentUser(c).roles.includes('admin')) throw AppError.forbidden('Administrators only');
    const id = IdSchema.safeParse(c.req.param('id'));
    if (!id.success) throw AppError.badRequest('The message id must be a UUID');
    const trace = await service.forMessage(id.data);
    if (!trace) throw AppError.notFound('Message not found');
    return c.json(trace);
  });

  return routes;
}
