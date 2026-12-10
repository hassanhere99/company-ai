import { randomUUID } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Logger } from 'pino';
import { hasValidServiceToken, USER_EMAIL_HEADER } from './auth.js';

/** Who is calling, as CLAIMED by the API (see auth.ts: placeholder until layer 5). */
export interface Caller {
  /** Lower-cased, validated. Undefined for calls that carry no user (tool discovery). */
  email: string | undefined;
}

export interface McpAppOptions {
  /** Used in logs and in the MCP `serverInfo`. */
  name: string;
  logger: Logger;
  /** The shared secret the API sends as `Authorization: Bearer <token>`. */
  serviceToken: string;
  /** Build a server with its tools for ONE request. The caller is known by then. */
  buildServer(caller: Caller): McpServer;
}

const EmailSchema = z.email();

function jsonError(status: 400 | 401 | 405, code: string, message: string, requestId: string) {
  return Response.json({ error: { code, message, requestId } }, { status });
}

/**
 * The HTTP shell of an MCP server: `POST /mcp` speaks Streamable HTTP, `GET /health/live` says
 * the process is up. Stateless: every request gets a fresh MCP server and transport, so there is no
 * session to lose and any instance can answer any call. Replies are plain JSON (no SSE stream),
 * which the Streamable HTTP spec allows and which keeps these servers simple.
 */
export function createMcpApp(options: McpAppOptions): Hono {
  const { name, logger, serviceToken } = options;
  const app = new Hono();

  app.get('/health/live', (c) => c.json({ status: 'ok', service: name }));

  app.all('/mcp', async (c) => {
    const requestId = c.req.header('x-request-id') ?? randomUUID();
    const log = logger.child({ requestId });

    // Check the secret before anything else, including the HTTP method.
    if (!hasValidServiceToken(c.req.header('authorization'), serviceToken)) {
      log.warn({ path: c.req.path }, 'rejected: missing or wrong service token');
      return jsonError(401, 'unauthorized', 'Missing or invalid service token', requestId);
    }
    if (c.req.method !== 'POST') {
      return jsonError(405, 'method_not_allowed', 'Use POST', requestId);
    }

    const rawEmail = c.req.header(USER_EMAIL_HEADER);
    let email: string | undefined;
    if (rawEmail !== undefined) {
      const parsed = EmailSchema.safeParse(rawEmail.trim());
      if (!parsed.success) return jsonError(400, 'bad_request', 'Invalid X-User-Email', requestId);
      email = parsed.data.toLowerCase();
    }

    const server = options.buildServer({ email });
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
