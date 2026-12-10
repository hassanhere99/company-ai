import { createFakeProvider, type FakeRule } from '@company-ai/api';
import { confirmationOf, parseSse } from '@company-ai/api/testkit';
import { createInMemoryTelemetry } from '@company-ai/telemetry/testkit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  newPerson,
  startApi,
  startHr,
  startSlack,
  startTestIssuer,
  type TestIssuer,
} from './stack.testkit.js';

/**
 * One trace across processes: the API calls an MCP server and the server's own spans (auth, policy
 * decision, database) carry the API request's trace id. Both tracers write to one in-memory exporter.
 */
const telemetry = createInMemoryTelemetry();
let idp: TestIssuer;
let hr: Awaited<ReturnType<typeof startHr>>;
let slack: Awaited<ReturnType<typeof startSlack>>;

beforeAll(async () => {
  idp = await startTestIssuer();
  hr = await startHr(idp, 0, telemetry.tracerFor('mcp-hr'));
  slack = await startSlack(idp, telemetry.tracerFor('mcp-slack'));
});
afterAll(async () => {
  await Promise.all([hr.close(), slack.close()]);
  await idp.close();
});

const rules: FakeRule[] = [
  {
    when: 'balance',
    toolCalls: [{ name: 'hr__get_leave_balance', arguments: {} }],
    reply: 'You have leave.',
  },
  {
    when: 'general',
    toolCalls: [
      { name: 'slack__post_message', arguments: { channel: '#general', text: 'hello all' } },
    ],
    reply: 'Tried.',
  },
];

/** The API as an intern, with the HR and Slack servers behind it, all traced into one exporter. */
async function intern() {
  const person = newPerson();
  await hr.seed([person]);
  const api = await startApi({
    idp,
    llm: createFakeProvider({ rules }),
    person,
    roles: ['intern'],
    servers: [
      { name: 'hr', url: hr.url },
      { name: 'slack', url: slack.url },
    ],
    tracer: telemetry.tracerFor('company-ai-api'),
  });
  const post = (path: string, body: unknown) =>
    api.app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  return { api, post };
}

describe('API and MCP server in one trace', () => {
  it('a read tool: the API request, the tool call and the HR server spans share a trace id', async () => {
    const { api, post } = await intern();
    const res = await post('/chat', { message: 'what is my leave balance' });
    await res.text();
    await api.close();
    const traceId = res.headers.get('x-trace-id') ?? '';
    const spans = telemetry.spans().filter((s) => s.traceId === traceId);
    expect(new Set(spans.map((s) => s.service))).toEqual(new Set(['company-ai-api', 'mcp-hr']));

    const apiRoot = spans.find((s) => s.name === 'HTTP request');
    expect(apiRoot?.service).toBe('company-ai-api');
    const toolCall = spans.find((s) => s.name === 'execute_tool hr.get_leave_balance');
    expect(toolCall?.parentSpanId).toBe(apiRoot?.spanId);

    // the server's request span is a child of the API's tool span
    const call = spans.find(
      (s) => s.service === 'mcp-hr' && s.attributes['mcp.method.name'] === 'tools/call',
    );
    expect(call?.parentSpanId).toBe(toolCall?.spanId);
    const below = spans.filter((s) => s.parentSpanId === call?.spanId);
    expect(below.map((s) => s.name).sort()).toEqual(['auth', 'mcp.tool get_leave_balance']);
    const tool = below.find((s) => s.name === 'mcp.tool get_leave_balance');
    expect(tool?.attributes).toMatchObject({ 'policy.decision': 'allowed' });
    // and the database work of the tool is under the tool's span
    const db = spans.filter((s) => s.name === 'db.query' && s.parentSpanId === tool?.spanId);
    expect(db.length).toBeGreaterThan(0);
    expect(db[0]?.attributes).toMatchObject({
      'db.system.name': 'postgresql',
      'db.operation.name': 'select',
    });
    // spans never hold SQL text or values
    expect(JSON.stringify(spans)).not.toMatch(/select .* from/i);
  });

  it('a refusal by the server shows as the policy decision "denied" in the same trace as the API decision', async () => {
    const { api, post } = await intern();
    const asked = await post('/chat', { message: 'general mein post karo' });
    const action = confirmationOf(parseSse(await asked.text()));
    const res = await post('/chat/confirm', { actionId: action.actionId, approve: true });
    await res.text();
    await api.close();

    const traceId = res.headers.get('x-trace-id') ?? '';
    const spans = telemetry.spans().filter((s) => s.traceId === traceId);
    expect(
      spans.find((s) => s.name === 'execute_tool slack.post_message')?.attributes,
    ).toMatchObject({
      'tool.decision': 'denied',
      'tool.decided_by': 'server',
      'tool.reason': 'forbidden',
    });
    expect(spans.find((s) => s.name === 'mcp.tool post_message')).toMatchObject({
      service: 'mcp-slack',
      attributes: { 'policy.decision': 'denied', 'tool.result': 'forbidden' },
    });
    // the confirming request is a different request, hence a different trace from the first one
    expect(traceId).not.toBe(asked.headers.get('x-trace-id'));
  });
});
