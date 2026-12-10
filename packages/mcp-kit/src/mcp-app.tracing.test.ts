import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createTokenVerifier } from '@company-ai/oidc';
import { startTestIssuer, type TestIssuer } from '@company-ai/oidc/testkit';
import { createInMemoryTelemetry } from '@company-ai/telemetry/testkit';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger, createMcpApp, ForbiddenError, listen, runTool, ToolError } from './index.js';

/** The MCP server joins the trace of its caller: auth, the tool and its policy decision are spans of it. */
const telemetry = createInMemoryTelemetry();
const apiTracer = telemetry.tracerFor('company-ai-api');
let idp: TestIssuer;
let server: Server;
let url: string;

beforeAll(async () => {
  idp = await startTestIssuer();
  const app = createMcpApp({
    name: 'kit-trace',
    logger: createLogger({ level: 'silent', pretty: false }),
    tracer: telemetry.tracerFor('mcp-kit-trace'),
    verifier: createTokenVerifier({
      issuer: idp.issuer,
      audience: 'mcp-kit-trace',
      jwksUrl: idp.jwksUrl,
    }),
    buildServer: () => {
      const mcp = new McpServer({ name: 'kit-trace', version: '0.0.0' });
      const tool = (name: string, body: () => Promise<unknown>) =>
        mcp.registerTool(name, { description: name }, () => runTool(name, body, () => undefined));
      tool('ok', () => Promise.resolve({ fine: true }));
      tool('deny', () => Promise.reject(new ForbiddenError()));
      tool('rule', () => Promise.reject(new ToolError('rule says no')));
      tool('bug', () => Promise.reject(new Error('db host 10.0.0.9 refused')));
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

async function callTool(name: string, headers: Record<string, string> = {}, token?: string) {
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: {
        headers: {
          authorization: `Bearer ${token ?? (await idp.sign({ sub: 's', roles: ['hr'], aud: 'mcp-kit-trace' }))}`,
          ...headers,
        },
      },
    }),
  );
  try {
    await client.callTool({ name, arguments: {} });
  } finally {
    await client.close();
  }
}

/** Call a tool as the API does: under a span of its own whose traceparent is sent along. */
async function viaApi(name: string) {
  const span = apiTracer.startSpan(`execute_tool ${name}`);
  await callTool(name, span.propagationHeaders());
  span.end();
  return span.traceId ?? '';
}

const inTrace = (traceId: string) => telemetry.spans().filter((s) => s.traceId === traceId);

describe('trace propagation into an MCP server', () => {
  it('the server spans share the trace id of the caller, and hang under its span', async () => {
    const traceId = await viaApi('ok');
    const spans = inTrace(traceId);
    const caller = spans.find((s) => s.service === 'company-ai-api');
    const requests = spans.filter((s) => s.name === 'mcp.request kit-trace');
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((s) => s.service === 'mcp-kit-trace')).toBe(true);
    // every request of the MCP session (initialize, tools/call, ...) is a child of the caller's span
    expect(requests.every((s) => s.parentSpanId === caller?.spanId)).toBe(true);
  });

  it('the tool call has auth, and a tool span with the policy decision "allowed"', async () => {
    const traceId = await viaApi('ok');
    const spans = inTrace(traceId);
    const call = spans.find(
      (s) => s.name === 'mcp.request kit-trace' && s.attributes['mcp.method.name'] === 'tools/call',
    );
    expect(call?.attributes).toMatchObject({ 'gen_ai.tool.name': 'ok' });
    const children = spans.filter((s) => s.parentSpanId === call?.spanId);
    expect(children.map((s) => s.name).sort()).toEqual(['auth', 'mcp.tool ok']);
    expect(children.find((s) => s.name === 'auth')?.attributes).toMatchObject({
      'auth.result': 'ok',
      'auth.roles': ['hr'],
    });
    expect(children.find((s) => s.name === 'mcp.tool ok')?.attributes).toMatchObject({
      'policy.decision': 'allowed',
      'tool.result': 'ok',
    });
  });

  it('a refused tool is "denied", a business rule is "allowed but rejected", a bug is an error without its message', async () => {
    const decisions: Record<string, unknown> = {};
    for (const name of ['deny', 'rule', 'bug']) {
      const traceId = await viaApi(name);
      const span = inTrace(traceId).find((s) => s.name === `mcp.tool ${name}`);
      decisions[name] = [
        span?.attributes['policy.decision'],
        span?.attributes['tool.result'],
        span?.status,
      ];
    }
    expect(decisions).toEqual({
      deny: ['denied', 'forbidden', 'unset'],
      rule: ['allowed', 'rejected_by_rule', 'unset'],
      bug: [undefined, 'internal_error', 'error'],
    });
    expect(JSON.stringify(telemetry.spans())).not.toContain('10.0.0.9');
  });

  it('a rejected token is a failed auth span, still in the callers trace, and the request is a 401', async () => {
    const span = apiTracer.startSpan('execute_tool ok');
    const bad = await idp.sign({ sub: 's', aud: 'some-other-service' });
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${bad}`,
        ...span.propagationHeaders(),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    span.end();
    expect(res.status).toBe(401);
    const spans = inTrace(span.traceId ?? '');
    expect(spans.find((s) => s.name === 'auth')).toMatchObject({
      status: 'error',
      attributes: { 'auth.result': 'rejected' },
    });
    expect(spans.find((s) => s.name === 'mcp.request kit-trace')?.attributes).toMatchObject({
      'http.response.status_code': 401,
    });
  });

  it('without a traceparent (or with a garbage one) the server starts its own trace', async () => {
    telemetry.reset();
    await callTool('ok');
    await callTool('ok', { traceparent: 'not-a-traceparent' });
    const requests = telemetry.byName('mcp.request kit-trace');
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((s) => s.parentSpanId === undefined)).toBe(true);
  });
});
