import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createMcpApp, createLogger, jsonResult, listen, runTool, ToolError } from './index.js';

const TOKEN = 'test-service-token-123';
const logger = createLogger({ level: 'silent', pretty: false });
let server: Server;
let url: string;

beforeAll(async () => {
  const app = createMcpApp({
    name: 'kit-test',
    logger,
    serviceToken: TOKEN,
    buildServer: (caller) => {
      const mcp = new McpServer({ name: 'kit-test', version: '0.0.0' });
      mcp.registerTool(
        'whoami',
        { description: 'Echo the caller', annotations: { readOnlyHint: true } },
        () => jsonResult({ email: caller.email ?? null }),
      );
      mcp.registerTool(
        'fail',
        { description: 'Always fails', inputSchema: z.object({ kind: z.enum(['rule', 'bug']) }) },
        ({ kind }) =>
          runTool(
            () =>
              Promise.reject(
                kind === 'rule'
                  ? new ToolError('rule says no')
                  : new Error('db host 10.0.0.9 refused'),
              ),
            () => undefined,
          ),
      );
      return mcp;
    },
  });
  const started = await listen(app, 0);
  server = started.server;
  url = `http://127.0.0.1:${started.port}/mcp`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function connect(headers: Record<string, string>) {
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }),
  );
  return client;
}
const auth = { authorization: `Bearer ${TOKEN}` };

describe('createMcpApp', () => {
  it('serves tools over Streamable HTTP and passes the caller email (lower-cased) to them', async () => {
    const client = await connect({ ...auth, 'x-user-email': ' Sara.Khan@Acme.test ' });
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(['fail', 'whoami']);
    expect(tools.tools.find((t) => t.name === 'whoami')?.annotations?.readOnlyHint).toBe(true);
    const result = await client.callTool({ name: 'whoami', arguments: {} });
    expect(JSON.parse((result.content as { text: string }[])[0]?.text ?? '')).toEqual({
      email: 'sara.khan@acme.test',
    });
    await client.close();
  });

  it('allows calls without a user (discovery)', async () => {
    const client = await connect(auth);
    const result = await client.callTool({ name: 'whoami', arguments: {} });
    expect(JSON.parse((result.content as { text: string }[])[0]?.text ?? '')).toEqual({
      email: null,
    });
    await client.close();
  });

  it.each([
    ['no Authorization header', {}],
    ['the wrong token', { authorization: 'Bearer nope' }],
    ['a non-bearer scheme', { authorization: `Basic ${TOKEN}` }],
  ])('answers 401 with %s', async (_name, headers) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).not.toContain(TOKEN);
  });

  it('rejects a malformed X-User-Email and other HTTP methods', async () => {
    const bad = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...auth,
        'x-user-email': 'not an email',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(bad.status).toBe(400);
    expect((await fetch(url, { headers: auth })).status).toBe(405);
  });

  it('returns a ToolError as a readable error result and hides unexpected errors', async () => {
    const client = await connect(auth);
    const rule = await client.callTool({ name: 'fail', arguments: { kind: 'rule' } });
    expect(rule.isError).toBe(true);
    expect(JSON.stringify(rule.content)).toContain('rule says no');
    const bug = await client.callTool({ name: 'fail', arguments: { kind: 'bug' } });
    expect(bug.isError).toBe(true);
    expect(JSON.stringify(bug.content)).not.toContain('10.0.0.9');
    await client.close();
  });
});
