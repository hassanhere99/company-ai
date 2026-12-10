import { ERROR_KIND_META_KEY, FORBIDDEN_KIND } from '@company-ai/contracts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

/** A tool as an MCP server describes it, reduced to what we use. */
export interface RemoteTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnlyHint: boolean | undefined;
}

export interface RemoteResult {
  isError: boolean;
  /** The server refused: the caller is not allowed (a policy decision, not a failure). */
  forbidden?: boolean;
  content: { type: string; text?: string }[];
}

export interface McpConnector {
  /** `token`: a bearer token whose audience is this server (see `McpTokenProvider`). */
  listTools(
    server: { url: string },
    opts: { token: string; signal: AbortSignal },
  ): Promise<RemoteTool[]>;
  callTool(
    server: { url: string },
    call: { name: string; arguments: Record<string, unknown> },
    opts: {
      token: string;
      requestId?: string;
      /** W3C trace context of the caller's span. */
      traceHeaders?: Record<string, string>;
      signal: AbortSignal;
      timeoutMs: number;
    },
  ): Promise<RemoteResult>;
}

/**
 * Talk to an MCP server over Streamable HTTP. The servers are stateless, so each operation opens a
 * short-lived client (initialize, one request, close) and no session has to be kept alive.
 *
 * Every request carries `Authorization: Bearer <token>`, a token made for that one server. Who the
 * caller is comes from that token alone; there is no other identity header.
 */
export function createMcpConnector(): McpConnector {
  async function withClient<T>(
    url: string,
    token: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    body: (client: Client) => Promise<T>,
  ): Promise<T> {
    const client = new Client({ name: 'company-ai-api', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}`, ...headers } },
    });
    try {
      await client.connect(transport, { signal });
      return await body(client);
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  return {
    listTools: (server, { token, signal }) =>
      withClient(server.url, token, {}, signal, async (client) => {
        const tools: RemoteTool[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined, { signal });
          for (const t of page.tools) {
            tools.push({
              name: t.name,
              description: t.description ?? '',
              inputSchema: t.inputSchema,
              readOnlyHint: t.annotations?.readOnlyHint,
            });
          }
          cursor = page.nextCursor;
        } while (cursor);
        return tools;
      }),

    callTool: (server, call, { token, requestId, traceHeaders, signal, timeoutMs }) =>
      withClient(
        server.url,
        token,
        { ...(requestId ? { 'x-request-id': requestId } : {}), ...traceHeaders },
        signal,
        async (client) => {
          const result = await client.callTool(call, undefined, { signal, timeout: timeoutMs });
          return {
            isError: result.isError === true,
            forbidden: result._meta?.[ERROR_KIND_META_KEY] === FORBIDDEN_KIND,
            content: Array.isArray(result.content)
              ? (result.content as { type: string; text?: string }[])
              : [],
          };
        },
      ),
  };
}
