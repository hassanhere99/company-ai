import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { listen } from '@company-ai/mcp-kit';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildJira, newEmail, newKey, TEST_TOKEN } from '../test/testkit.js';

const jira = buildJira();
let server: Server;
let url: URL;
beforeAll(async () => {
  const started = await listen(jira.app, 0);
  server = started.server;
  url = new URL(`http://127.0.0.1:${started.port}/mcp`);
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await jira.close();
});

async function call(email: string, name: string, args: Record<string, unknown>) {
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${TEST_TOKEN}`, 'x-user-email': email } },
    }),
  );
  try {
    const result = await client.callTool({ name, arguments: args });
    return {
      isError: result.isError === true,
      text: (result.content as { text: string }[])[0]?.text ?? '',
    };
  } finally {
    await client.close();
  }
}

describe('jira MCP server', () => {
  it('lists its tools: create_ticket writes, list_my_tickets only reads', async () => {
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${TEST_TOKEN}` } },
      }),
    );
    const { tools } = await client.listTools();
    await client.close();
    expect(Object.fromEntries(tools.map((t) => [t.name, t.annotations?.readOnlyHint]))).toEqual({
      create_ticket: false,
      list_my_tickets: true,
    });
  });

  it('creates a ticket once per key and lists it', async () => {
    const me = newEmail();
    const args = {
      summary: 'VPN down',
      description: 'Cannot connect from home',
      priority: 'high',
      idempotencyKey: newKey(),
    };
    const first = await call(me, 'create_ticket', args);
    const second = await call(me, 'create_ticket', args);
    expect(JSON.parse(first.text)).toMatchObject({
      replayed: false,
      ticket: { summary: 'VPN down' },
    });
    expect(JSON.parse(second.text)).toMatchObject({ replayed: true });
    const mine = JSON.parse((await call(me, 'list_my_tickets', {})).text) as unknown[];
    expect(mine).toHaveLength(1);
  });

  it('rejects arguments that break the schema', async () => {
    const result = await call(newEmail(), 'create_ticket', {
      summary: 'x',
      description: 'y',
      priority: 'urgent!!',
      idempotencyKey: newKey(),
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/priority/);
  });

  it('refuses a caller without the service token', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(401);
  });
});
