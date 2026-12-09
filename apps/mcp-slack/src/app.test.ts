import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { listen } from '@company-ai/mcp-kit';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSlack, newEmail, newKey, TEST_TOKEN } from '../test/testkit.js';

const slack = buildSlack();
let server: Server;
let url: URL;
beforeAll(async () => {
  const started = await listen(slack.app, 0);
  server = started.server;
  url = new URL(`http://127.0.0.1:${started.port}/mcp`);
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await slack.close();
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

describe('slack MCP server', () => {
  it('lists post_message as a write tool', async () => {
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { authorization: `Bearer ${TEST_TOKEN}` } },
      }),
    );
    const { tools } = await client.listTools();
    await client.close();
    expect(tools.map((t) => [t.name, t.annotations?.readOnlyHint])).toEqual([
      ['post_message', false],
    ]);
  });

  it('posts once per key', async () => {
    const me = newEmail();
    const args = { channel: '#general', text: 'standup in 5', idempotencyKey: newKey() };
    const first = await call(me, 'post_message', args);
    const second = await call(me, 'post_message', args);
    expect(JSON.parse(first.text)).toMatchObject({
      replayed: false,
      message: { channel: '#general' },
    });
    expect(JSON.parse(second.text)).toMatchObject({ replayed: true });
  });

  it('rejects a bad channel name', async () => {
    const result = await call(newEmail(), 'post_message', {
      channel: 'Not A Channel',
      text: 'hi',
      idempotencyKey: newKey(),
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/channel/);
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
