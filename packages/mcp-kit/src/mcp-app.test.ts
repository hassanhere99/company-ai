import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTokenVerifier } from '@company-ai/oidc';
import { startTestIssuer, type TestIssuer } from '@company-ai/oidc/testkit';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createMcpApp, createLogger, jsonResult, listen, runTool, ToolError } from './index.js';

const logger = createLogger({ level: 'silent', pretty: false });
let idp: TestIssuer;
let server: Server;
let url: string;

const sara = {
  sub: 'sara-sub',
  email: 'Sara.Khan@Acme.test',
  name: 'Sara',
  roles: ['hr', 'default-roles-acme', 'wizard'],
};
/** A token as the API's token exchange hands it out: audience = this server. */
const forThisServer = (claims = sara) => idp.sign({ ...claims, aud: 'mcp-kit-test' });

beforeAll(async () => {
  idp = await startTestIssuer();
  const app = createMcpApp({
    name: 'kit-test',
    logger,
    verifier: createTokenVerifier({
      issuer: idp.issuer,
      audience: 'mcp-kit-test',
      jwksUrl: idp.jwksUrl,
    }),
    buildServer: (caller) => {
      const mcp = new McpServer({ name: 'kit-test', version: '0.0.0' });
      mcp.registerTool(
        'whoami',
        { description: 'Echo the caller', annotations: { readOnlyHint: true } },
        () => jsonResult(caller),
      );
      mcp.registerTool(
        'fail',
        { description: 'Always fails', inputSchema: z.object({ kind: z.enum(['rule', 'bug']) }) },
        ({ kind }) =>
          runTool(
            'fail',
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
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await idp.close();
});

async function connect(token: string) {
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

const rawCall = (headers: Record<string, string>, method = 'POST') =>
  fetch(url, {
    method,
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    ...(method === 'POST'
      ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }
      : {}),
  });

describe('createMcpApp: the caller is the token', () => {
  it('serves tools and tells them who is calling: sub, lower-cased email, and only known roles', async () => {
    const client = await connect(await forThisServer());
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(['fail', 'whoami']);
    expect(tools.tools.find((t) => t.name === 'whoami')?.annotations?.readOnlyHint).toBe(true);
    const result = await client.callTool({ name: 'whoami', arguments: {} });
    expect(JSON.parse((result.content as { text: string }[])[0]?.text ?? '')).toEqual({
      sub: 'sara-sub',
      email: 'sara.khan@acme.test',
      roles: ['hr'],
    });
    await client.close();
  });

  it('accepts a token with no user claims (the API discovery identity): no email, no roles', async () => {
    const client = await connect(await idp.sign({ sub: 'service-account-x', aud: 'mcp-kit-test' }));
    const result = await client.callTool({ name: 'whoami', arguments: {} });
    expect(JSON.parse((result.content as { text: string }[])[0]?.text ?? '')).toEqual({
      sub: 'service-account-x',
      roles: [],
    });
    await client.close();
  });

  it('ignores X-User-Email: a header cannot claim an identity any more', async () => {
    const client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: {
          headers: {
            authorization: `Bearer ${await forThisServer()}`,
            'x-user-email': 'imran.qureshi@acme.test',
          },
        },
      }),
    );
    const result = await client.callTool({ name: 'whoami', arguments: {} });
    expect(JSON.stringify(result.content)).toContain('sara.khan@acme.test');
    expect(JSON.stringify(result.content)).not.toContain('imran');
    await client.close();
  });
});

describe('createMcpApp: tokens that are refused (401, WWW-Authenticate: Bearer)', () => {
  it('refuses a call with no Authorization header, or one that is not a bearer token', async () => {
    for (const headers of [
      {} as Record<string, string>,
      { authorization: 'Basic abc' },
      { authorization: 'Bearer' },
    ]) {
      const res = await rawCall(headers);
      expect(res.status, JSON.stringify(headers)).toBe(401);
      expect(res.headers.get('www-authenticate')).toMatch(/^Bearer/);
    }
  });

  it('refuses every kind of bad token and never echoes it back', async () => {
    const bad = await idp.badTokens(sara, 'mcp-kit-test');
    for (const [name, token] of Object.entries(bad)) {
      const res = await rawCall({ authorization: `Bearer ${token}` });
      expect(res.status, name).toBe(401);
      expect(res.headers.get('www-authenticate'), name).toContain('invalid_token');
      expect(JSON.stringify(await res.json()), name).not.toContain(token);
    }
  });

  it('NO PASSTHROUGH: refuses the token the user holds for the API (aud company-ai-api)', async () => {
    const apiToken = await idp.userToken(sara);
    expect((await rawCall({ authorization: `Bearer ${apiToken}` })).status).toBe(401);
  });

  it('refuses a token that was issued for another MCP server', async () => {
    for (const aud of ['mcp-hr', 'mcp-jira', 'mcp-slack']) {
      const token = await idp.sign({ ...sara, aud });
      expect((await rawCall({ authorization: `Bearer ${token}` })).status, aud).toBe(401);
    }
  });

  it('refuses a token that lists several audiences when this server is not one of them', async () => {
    const token = await idp.sign({ ...sara, aud: ['company-ai-api', 'mcp-hr'] });
    expect((await rawCall({ authorization: `Bearer ${token}` })).status).toBe(401);
  });

  it('answers 401 before it looks at the method, and 405 only for a valid token', async () => {
    expect((await rawCall({}, 'GET')).status).toBe(401);
    expect(
      (await rawCall({ authorization: `Bearer ${await forThisServer()}` }, 'GET')).status,
    ).toBe(405);
  });

  it('answers 503 (not 401) when it cannot fetch the identity provider keys', async () => {
    const lost = createMcpApp({
      name: 'lost',
      logger,
      verifier: createTokenVerifier({
        issuer: idp.issuer,
        audience: 'mcp-kit-test',
        jwksUrl: 'http://127.0.0.1:1/certs',
        jwksTimeoutMs: 300,
      }),
      buildServer: () => new McpServer({ name: 'x', version: '0' }),
    });
    const res = await lost.request('/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${await forThisServer()}` },
    });
    expect(res.status).toBe(503);
  });

  it('keeps /health/live open', async () => {
    const res = await fetch(url.replace('/mcp', '/health/live'));
    expect(res.status).toBe(200);
  });
});

describe('createMcpApp: tool results', () => {
  it('returns a ToolError as a readable error result and hides unexpected errors', async () => {
    const client = await connect(await forThisServer());
    const rule = await client.callTool({ name: 'fail', arguments: { kind: 'rule' } });
    expect(rule.isError).toBe(true);
    expect(JSON.stringify(rule.content)).toContain('rule says no');
    const bug = await client.callTool({ name: 'fail', arguments: { kind: 'bug' } });
    expect(bug.isError).toBe(true);
    expect(JSON.stringify(bug.content)).not.toContain('10.0.0.9');
    await client.close();
  });
});
