import { randomUUID } from 'node:crypto';
import type { Role } from '@company-ai/contracts';
import {
  IdentityProviderUnavailableError,
  TokenRejectedError,
  type TokenVerifier,
} from '@company-ai/oidc';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import type { Logger } from 'pino';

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
  const app = new Hono();

  app.get('/health/live', (c) => c.json({ status: 'ok', service: name }));

  app.all('/mcp', async (c) => {
    const requestId = c.req.header('x-request-id') ?? randomUUID();
    const log = logger.child({ requestId });

    const bearer = /^Bearer +([^\s]+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
    if (!bearer) {
      return jsonError(401, 'unauthorized', 'A bearer access token is required', requestId, {
        'WWW-Authenticate': 'Bearer',
      });
    }
    let caller: Caller;
    try {
      const token = await verifier.verify(bearer);
      caller = { sub: token.sub, email: token.email, roles: token.roles };
    } catch (err) {
      if (err instanceof TokenRejectedError) {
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
    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } catch (err) {
      log.error({ err }, 'mcp request failed');
      return jsonError(400, 'bad_request', 'The MCP request could not be handled', requestId);
    } finally {
      // In JSON mode the response is already complete, so closing now is safe.
      void server.close().catch(() => undefined);
    }
  });

  return app;
}
