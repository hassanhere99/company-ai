import { randomUUID } from 'node:crypto';
import type { Role } from '@company-ai/contracts';
import {
  IdentityProviderUnavailableError,
  TokenRejectedError,
  type TokenVerifier,
} from '@company-ai/oidc';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { noopTracer, type Span, type Tracer } from '@company-ai/telemetry';
import { Hono, type Context } from 'hono';
import type { Logger } from 'pino';
import { runInSpan } from './tracing.js';

/**
 * Who is calling, taken ONLY from the verified access token. There is no header to claim an identity
 * with and no shared secret: if the token is not valid for this server, there is no caller.
 */
export interface Caller {
  /** The token's `sub`. */
  sub: string;
  /** Lower-cased work email. Undefined for a token that carries none (the API's discovery token). */
  email: string | undefined;
  /** Known Acme roles from the token. Empty for a token that has none. */
  roles: Role[];
}

export interface McpAppOptions {
  /** Used in logs and in the MCP `serverInfo`. */
  name: string;
  logger: Logger;
  /**
   * Verifies the bearer token for THIS server: issuer, signature (RS256/ES256) and an `aud` equal to
   * this server's own name (for example `mcp-hr`). A token meant for the API or for another server is
   * rejected; this is why the API exchanges tokens instead of forwarding the user's (ADR 0002).
   */
  verifier: TokenVerifier;
  /**
   * Where this server's spans go (default: nowhere). A `traceparent` header on the request makes them
   * children of the caller's span, so the API's trace continues here: auth, policy decision, database.
   */
  tracer?: Tracer;
  /** Build a server with its tools for ONE request. The caller is known by then. */
  buildServer(caller: Caller): McpServer;
}

function jsonError(
  status: 401 | 405 | 503 | 400,
  code: string,
  message: string,
  requestId: string,
  headers: Record<string, string> = {},
) {
  return Response.json({ error: { code, message, requestId } }, { status, headers });
}

/**
 * The HTTP shell of an MCP server: `POST /mcp` speaks Streamable HTTP, `GET /health/live` says
 * the process is up. Stateless: every request gets a fresh MCP server and transport, so there is no
 * session to lose and any instance can answer any call. Replies are plain JSON (no SSE stream),
 * which the Streamable HTTP spec allows and which keeps these servers simple.
 *
 * Every request to `/mcp` must carry `Authorization: Bearer <token>` that `verifier` accepts. The
 * answer to a missing or bad token is a 401 with `WWW-Authenticate: Bearer`, the same for every
 * reason (the reason goes to the log), and it is given before the HTTP method is even looked at.
 */
export function createMcpApp(options: McpAppOptions): Hono {
  const { name, logger, verifier } = options;
  const tracer = options.tracer ?? noopTracer;
  const app = new Hono();

  app.get('/health/live', (c) => c.json({ status: 'ok', service: name }));

  app.all('/mcp', async (c) => {
    const requestId = c.req.header('x-request-id') ?? randomUUID();
    const log = logger.child({ requestId });

    // Join the caller's trace. Only this server's own spans are made here; the caller is the API holding
    // a token made for this server, and a missing or malformed header simply starts a new trace.
    const span = tracer.startSpan(`mcp.request ${name}`, {
      kind: 'server',
      attributes: {
        'mcp.server': name,
        'http.request.method': c.req.method,
        'request.id': requestId,
      },
      parent: tracer.extract({
        traceparent: c.req.header('traceparent'),
        tracestate: c.req.header('tracestate'),
      }),
    });
    try {
      return await handle(c, span, requestId, log);
    } catch (err) {
      span.fail(err);
      throw err;
    } finally {
      span.end();
    }
  });

  async function handle(c: Context, span: Span, requestId: string, log: Logger): Promise<Response> {
    const authSpan = span.child('auth');
    const bearer = /^Bearer +([^\s]+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
    if (!bearer) {
      authSpan.setAttributes({ 'auth.result': 'missing_token' });
      authSpan.end();
      span.setAttributes({ 'http.response.status_code': 401 });
      return jsonError(401, 'unauthorized', 'A bearer access token is required', requestId, {
        'WWW-Authenticate': 'Bearer',
      });
    }
    let caller: Caller;
    try {
      const token = await verifier.verify(bearer);
      caller = { sub: token.sub, email: token.email, roles: token.roles };
      authSpan.setAttributes({ 'auth.result': 'ok', 'auth.roles': token.roles });
      authSpan.end();
    } catch (err) {
      authSpan.setAttributes({
        'auth.result': err instanceof TokenRejectedError ? 'rejected' : 'error',
        ...(err instanceof TokenRejectedError ? { 'auth.reason': err.reason } : {}),
      });
      authSpan.fail(err);
      authSpan.end();
      if (err instanceof TokenRejectedError) {
        span.setAttributes({ 'http.response.status_code': 401 });
        log.warn({ reason: err.reason }, 'rejected: token not valid for this server');
        return jsonError(
          401,
          'unauthorized',
          'The access token is not valid for this server',
          requestId,
          {
            'WWW-Authenticate': 'Bearer error="invalid_token"',
          },
        );
      }
      if (err instanceof IdentityProviderUnavailableError) {
        log.error({ err }, 'identity provider unreachable');
        return jsonError(503, 'service_unavailable', 'Cannot verify tokens right now', requestId);
      }
      throw err;
    }
    if (c.req.method !== 'POST') {
      return jsonError(405, 'method_not_allowed', 'Use POST', requestId);
    }

    const server = options.buildServer(caller);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true,
    });
    span.setAttributes(await describeCall(c.req.raw));
    try {
      await server.connect(transport);
      // Everything the tool does (policy decision, database) runs under this span.
      return await runInSpan(span, () => transport.handleRequest(c.req.raw));
    } catch (err) {
      log.error({ err }, 'mcp request failed');
      span.fail(err);
      return jsonError(400, 'bad_request', 'The MCP request could not be handled', requestId);
    } finally {
      // In JSON mode the response is already complete, so closing now is safe.
      void server.close().catch(() => undefined);
    }
  }

  return app;
}

/** The JSON-RPC method and (for a tool call) the tool name, read from a copy of the request. */
async function describeCall(request: Request): Promise<Record<string, string>> {
  const body: unknown = await request
    .clone()
    .json()
    .catch(() => undefined);
  if (typeof body !== 'object' || body === null || !('method' in body)) return {};
  const { method } = body as { method: unknown; params?: unknown };
  if (typeof method !== 'string') return {};
  const params = (body as { params?: { name?: unknown } }).params;
  return {
    'mcp.method.name': method.slice(0, 64),
    ...(method === 'tools/call' && typeof params?.name === 'string'
      ? { 'gen_ai.tool.name': params.name.slice(0, 64) }
      : {}),
  };
}
