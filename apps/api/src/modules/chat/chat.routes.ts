import { ChatRequestSchema, ConfirmRequestSchema } from '@company-ai/contracts';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { streamSSE } from 'hono/streaming';
import type { ZodType } from 'zod';
import { AppError, toErrorResponse } from '../../core/errors.js';
import type { AppEnv } from '../../core/http.js';
import { getCurrentUser } from '../identity/index.js';
import { toClientError } from './chat.errors.js';
import type { ChatService, ChatTurn } from './chat.service.js';

/** The message is capped at 4000 characters; this leaves room for JSON escaping and the id. */
const MAX_BODY_BYTES = 64 * 1024;

const limitBody = () =>
  bodyLimit({
    maxSize: MAX_BODY_BYTES,
    // bodyLimit types its context loosely, so restate ours to read the request id.
    onError: (ctx) => {
      const c = ctx as Context<AppEnv>;
      const err = new AppError('payload_too_large', 413, 'Request body is too large');
      const { body } = toErrorResponse(err, c.get('requestId'));
      return c.json(body, 413);
    },
  });

/** Read the JSON body and check it against a schema; a 400 before any streaming starts. */
async function readBody<T>(c: Context<AppEnv>, schema: ZodType<T>): Promise<T> {
  const raw: unknown = await c.req.json().catch(() => {
    throw AppError.badRequest('Request body must be valid JSON');
  });
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw AppError.badRequest(
      'Invalid request',
      parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return parsed.data;
}

/** Aborts when the client disconnects, whichever way the runtime reports it. */
function disconnectSignal(c: Context<AppEnv>) {
  const disconnect = new AbortController();
  return { disconnect, signal: AbortSignal.any([disconnect.signal, c.req.raw.signal]) };
}

function sendTurn(
  c: Context<AppEnv>,
  turn: ChatTurn,
  { disconnect, signal }: ReturnType<typeof disconnectSignal>,
) {
  const logger = c.get('logger');
  // The request is over when the stream is, not when this handler returns.
  c.set('deferSpanEnd', true);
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
    } finally {
      c.get('endSpan')();
    }
  });
}

/**
 * Mounted at /chat.
 * - `POST /chat` answers a question with `text/event-stream`. If the model proposes a write action
 *   the stream ends with `confirmation_required`.
 * - `POST /chat/confirm` `{ actionId, approve }` answers that event: also `text/event-stream`.
 *   404 for an unknown, expired or someone else's action; 409 if it was already answered.
 */
export function createChatRoutes(service: ChatService): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.post('/', limitBody(), async (c) => {
    const user = getCurrentUser(c);
    const request = await readBody(c, ChatRequestSchema);
    const abort = disconnectSignal(c);
    const turn = await service.start({
      userId: user.id,
      userName: user.name,
      email: user.email,
      userToken: user.token,
      roles: user.roles,
      requestId: c.get('requestId'),
      request,
      span: c.get('span'),
      signal: abort.signal,
      logger: c.get('logger'),
    });
    return sendTurn(c, turn, abort);
  });

  routes.post('/confirm', limitBody(), async (c) => {
    const user = getCurrentUser(c);
    const { actionId, approve } = await readBody(c, ConfirmRequestSchema);
    const abort = disconnectSignal(c);
    const turn = await service.confirm({
      userId: user.id,
      userToken: user.token,
      roles: user.roles,
      requestId: c.get('requestId'),
      actionId,
      approve,
      span: c.get('span'),
      signal: abort.signal,
      logger: c.get('logger'),
    });
    return sendTurn(c, turn, abort);
  });

  return routes;
}
