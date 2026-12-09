import { ChatRequestSchema } from '@company-ai/contracts';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import { AppError, toErrorResponse } from '../../core/errors.js';
import type { AppEnv } from '../../core/http.js';
import { getCurrentUser } from '../identity/index.js';
import { toClientError } from './chat.errors.js';
import type { ChatService } from './chat.service.js';

/** The message is capped at 4000 characters; this leaves room for JSON escaping and the id. */
const MAX_BODY_BYTES = 64 * 1024;

/** Mounted at /chat. `POST /chat` answers with `text/event-stream`. */
export function createChatRoutes(service: ChatService): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.post(
    '/',
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      // bodyLimit types its context loosely, so restate ours to read the request id.
      onError: (ctx) => {
        const c = ctx as Context<AppEnv>;
        const err = new AppError('payload_too_large', 413, 'Request body is too large');
        const { body } = toErrorResponse(err, c.get('requestId'));
        return c.json(body, 413);
      },
    }),
    async (c) => {
      const user = getCurrentUser(c);
      const logger = c.get('logger');

      const raw: unknown = await c.req.json().catch(() => {
        throw AppError.badRequest('Request body must be valid JSON');
      });
      const parsed = ChatRequestSchema.safeParse(raw);
      if (!parsed.success) {
        throw AppError.badRequest(
          'Invalid request',
          parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        );
      }

      // Aborts when the client disconnects, whichever way the runtime reports it.
      const disconnect = new AbortController();
      const signal = AbortSignal.any([disconnect.signal, c.req.raw.signal]);

      const turn = await service.start({
        userId: user.id,
        userName: user.name,
        roles: user.roles,
        request: parsed.data,
        signal,
        logger,
      });

      c.header('X-Conversation-Id', turn.conversationId); // known even if the stream breaks
      c.header('X-Accel-Buffering', 'no'); // keep reverse proxies from buffering the stream
      return streamSSE(c, async (stream) => {
        stream.onAbort(() => disconnect.abort());
        try {
          // Keep draining even after a disconnect: the service uses that time to save the
          // partial answer, and it finishes quickly because the provider has been aborted.
          for await (const event of turn.events) {
            if (stream.aborted || signal.aborted) continue;
            await stream.writeSSE({ event: event.event, data: JSON.stringify(event.data) });
          }
        } catch (err) {
          // Not streamSSE's onError: that would send err.message to the client.
          logger.error({ err }, 'sse stream failed');
          await stream.writeSSE({ event: 'error', data: JSON.stringify(toClientError(err)) });
        }
      });
    },
  );

  return routes;
}
