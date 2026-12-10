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
  content: { type: string; text?: string }[];
}

export interface McpConnector {
  listTools(server: { url: string }, opts: { signal: AbortSignal }): Promise<RemoteTool[]>;
  callTool(
    server: { url: string },
    call: { name: string; arguments: Record<string, unknown> },
    opts: { userEmail: string; signal: AbortSignal; timeoutMs: number },
  ): Promise<RemoteResult>;
}

/**
 * Talk to an MCP server over Streamable HTTP. The servers are stateless, so each operation opens a
 * short-lived client (initialize, one request, close) and no session has to be kept alive.
 *
 * INSECURE PLACEHOLDER (layer 4): the service token proves "this is our API" and `X-User-Email`
 * CLAIMS who the user is. Layer 5 sends the user's own OAuth token instead.
 */
export function createMcpConnector({ serviceToken }: { serviceToken: string }): McpConnector {
  async function withClient<T>(
    url: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    body: (client: Client) => Promise<T>,
  ): Promise<T> {
    const client = new Client({ name: 'company-ai-api', version: '0.1.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${serviceToken}`, ...headers } },
    });
    try {
      await client.connect(transport, { signal });
      return await body(client);
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  return {
    listTools: (server, { signal }) =>
      withClient(server.url, {}, signal, async (client) => {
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

    callTool: (server, call, { userEmail, signal, timeoutMs }) =>
      withClient(server.url, { 'x-user-email': userEmail }, signal, async (client) => {
        const result = await client.callTool(call, undefined, { signal, timeout: timeoutMs });
        return {
          isError: result.isError === true,
          content: Array.isArray(result.content)
            ? (result.content as { type: string; text?: string }[])
            : [],
        };
      }),
  };
}
