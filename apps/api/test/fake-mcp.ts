import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  createLogger,
  createMcpApp,
  errorResult,
  jsonResult,
  listen,
  type Caller,
} from '@company-ai/mcp-kit';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Server } from 'node:http';
import type { z } from 'zod';

export const TEST_SERVICE_TOKEN = 'test-service-token-0123456789';

export interface FakeTool {
  /** The tool's own name on the server, e.g. `apply_leave`. */
  name: string;
  /** true: readOnlyHint true. false: readOnlyHint false. undefined: no annotations at all. */
  readOnly?: boolean;
  schema?: z.ZodObject;
  handler?: (args: Record<string, unknown>, caller: Caller) => unknown;
}

export interface RecordedCall {
  tool: string;
  args: Record<string, unknown>;
  email: string | undefined;
}

export interface FakeMcpServer {
  url: string;
  port: number;
  calls: RecordedCall[];
  close(): Promise<void>;
}

/**
 * A real MCP server (Streamable HTTP, service-token check) on a random port, with scripted tools.
 * The handler's return value becomes the JSON result; return `errorResult(...)` for a tool error,
 * or return a promise that never settles to simulate a hung tool.
 */
export async function startFakeMcp(tools: FakeTool[], port = 0): Promise<FakeMcpServer> {
  const calls: RecordedCall[] = [];
  const app = createMcpApp({
    name: 'fake-mcp',
    logger: createLogger({ level: 'silent', pretty: false }),
    serviceToken: TEST_SERVICE_TOKEN,
    buildServer(caller) {
      const mcp = new McpServer({ name: 'fake', version: '0.0.0' });
      for (const tool of tools) {
        mcp.registerTool(
          tool.name,
          {
            description: `The ${tool.name} tool`,
            ...(tool.schema ? { inputSchema: tool.schema } : {}),
            ...(tool.readOnly === undefined
              ? {}
              : { annotations: { readOnlyHint: tool.readOnly } }),
          },
          async (...params: unknown[]): Promise<CallToolResult> => {
            // With an input schema the SDK passes (args, extra); without one, just (extra).
            const args = (tool.schema ? params[0] : {}) as Record<string, unknown>;
            calls.push({ tool: tool.name, args, email: caller.email });
            const value: unknown = await Promise.resolve(
              tool.handler?.(args, caller) ?? { ok: true },
            );
            return isResult(value) ? value : jsonResult(value);
          },
        );
      }
      return mcp;
    },
  });
  const started = await listen(app, port);
  const server: Server = started.server;
  return {
    url: `http://127.0.0.1:${started.port}/mcp`,
    port: started.port,
    calls,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function isResult(value: unknown): value is CallToolResult {
  return typeof value === 'object' && value !== null && 'content' in value;
}

export { errorResult };
