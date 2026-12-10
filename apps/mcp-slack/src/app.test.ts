import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { listen } from '@company-ai/mcp-kit';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSlack, newEmail, newKey, startTestIssuer, tokenFor } from '../test/testkit.js';

const idp = await startTestIssuer();
const slack = buildSlack(idp);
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
  await idp.close();
});

async function call(email: string, name: string, args: Record<string, unknown>, roles?: string[]) {
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${await tokenFor(idp, email, roles)}` } },
    }),
  );
  try {
    const result = await client.callTool({ name, arguments: args });
    return {
      isError: result.isError === true,
      text: (result.content as { text: string }[])[0]?.text ?? '',
      kind: result._meta?.['acme/error'],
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
        requestInit: { headers: { authorization: `Bearer ${await tokenFor(idp, newEmail())}` } },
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
    const args = { channel: '#random', text: 'standup in 5', idempotencyKey: newKey() };
    const first = await call(me, 'post_message', args);
    const second = await call(me, 'post_message', args);
    expect(JSON.parse(first.text)).toMatchObject({
      replayed: false,
      message: { channel: '#random' },
    });
    expect(JSON.parse(second.text)).toMatchObject({ replayed: true });
  });

  it('policy: an intern may not post to #general or #announcements, but may post elsewhere', async () => {
    const me = newEmail();
    const post = (channel: string, roles: string[]) =>
      call(me, 'post_message', { channel, text: 'hello', idempotencyKey: newKey() }, roles);
    for (const channel of ['#general', '#announcements']) {
      const denied = await post(channel, ['intern']);
      expect(denied, channel).toMatchObject({ isError: true, kind: 'forbidden' });
      expect(denied.text).toMatch(/forbidden/i);
    }
    expect((await post('#random', ['intern'])).isError).toBe(false);
  });

  it('policy: #announcements is for hr and admin only; #general is open to employees', async () => {
    const me = newEmail();
    const post = (channel: string, roles: string[]) =>
      call(me, 'post_message', { channel, text: 'hello', idempotencyKey: newKey() }, roles);
    expect((await post('#announcements', ['employee'])).kind).toBe('forbidden');
    expect((await post('#announcements', ['hr'])).isError).toBe(false);
    expect((await post('#announcements', ['admin'])).isError).toBe(false);
    expect((await post('#general', ['employee'])).isError).toBe(false);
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

  it('refuses a call without a token, with the API token, and with another server token', async () => {
    const post = (authorization?: string) =>
      fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(authorization ? { authorization } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
    const claims = { sub: 'someone', email: 'someone@acme.test', roles: ['admin'] };
    expect((await post()).status).toBe(401);
    // The token the user holds for the API must never work here: no passthrough.
    expect((await post(`Bearer ${await idp.userToken(claims)}`)).status).toBe(401);
    const other = ['mcp-hr', 'mcp-jira', 'mcp-slack'].filter((a) => a !== 'mcp-slack');
    for (const aud of other) {
      expect((await post(`Bearer ${await idp.sign({ ...claims, aud })}`)).status, aud).toBe(401);
    }
  });
});
