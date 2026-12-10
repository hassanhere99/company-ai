import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Server } from 'node:http';
import { listen } from '@company-ai/mcp-kit';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildHr, newKey, newPerson, startTestIssuer, tokenFor } from '../test/testkit.js';

const idp = await startTestIssuer();
const hr = buildHr(idp);
const intern = newPerson({
  title: 'Intern',
  monthlySalary: 50_000,
  balances: { annual: 4, sick: 2, casual: 1 },
});
const ceo = newPerson({ title: 'CEO', fullName: 'Test CEO', monthlySalary: 9_000_000 });
let server: Server;
let url: URL;

beforeAll(async () => {
  await hr.seed([intern, ceo]);
  const started = await listen(hr.app, 0);
  server = started.server;
  url = new URL(`http://127.0.0.1:${started.port}/mcp`);
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await hr.close();
  await idp.close();
});

async function as(email: string | undefined, roles?: string[]) {
  const client = new Client({ name: 'test', version: '0.0.0' });
  // No email: the API's discovery identity (a token with no user claims).
  const token = email
    ? await tokenFor(idp, email, roles)
    : await idp.sign({ sub: 'service-account-company-ai-api', aud: 'mcp-hr' });
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  return client;
}

async function call(
  email: string | undefined,
  name: string,
  args: Record<string, unknown>,
  roles?: string[],
) {
  const client = await as(email, roles);
  try {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { text: string }[])[0]?.text ?? '';
    const kind = result._meta?.['acme/error'];
    return { isError: result.isError === true, text, kind };
  } finally {
    await client.close();
  }
}

describe('hr MCP server', () => {
  it('lists its four tools, marking the three readers read-only', async () => {
    const client = await as(undefined);
    const { tools } = await client.listTools();
    await client.close();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'apply_leave',
      'get_leave_balance',
      'get_my_salary',
      'get_salary',
    ]);
    const readOnly = Object.fromEntries(tools.map((t) => [t.name, t.annotations?.readOnlyHint]));
    expect(readOnly).toEqual({
      apply_leave: false,
      get_leave_balance: true,
      get_my_salary: true,
      get_salary: true,
    });
    const apply = tools.find((t) => t.name === 'apply_leave');
    expect(apply?.inputSchema.required).toEqual(
      expect.arrayContaining(['startDate', 'endDate', 'type', 'reason', 'idempotencyKey']),
    );
  });

  it('get_leave_balance answers for the caller named in the token', async () => {
    const result = await call(intern.email, 'get_leave_balance', {});
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.text)).toMatchObject({
      employeeEmail: intern.email,
      balances: { annual: 4, sick: 2, casual: 1 },
    });
  });

  it('a tool that needs a caller says so when none was sent', async () => {
    const result = await call(undefined, 'get_leave_balance', {});
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/who is asking/);
  });

  it('apply_leave writes once per idempotency key', async () => {
    const args = {
      startDate: '2026-12-21',
      endDate: '2026-12-22',
      type: 'annual',
      reason: 'wedding',
      idempotencyKey: newKey(),
    };
    const first = await call(intern.email, 'apply_leave', args);
    const second = await call(intern.email, 'apply_leave', args);
    expect(JSON.parse(first.text)).toMatchObject({ replayed: false, remainingDays: 2 });
    expect(JSON.parse(second.text)).toMatchObject({ replayed: true, remainingDays: 2 });
  });

  it('enforces business rules in the server and returns them as readable errors', async () => {
    const base = { type: 'annual', reason: 'x', idempotencyKey: newKey() };
    const reversed = await call(intern.email, 'apply_leave', {
      ...base,
      startDate: '2026-12-23',
      endDate: '2026-12-21',
    });
    expect(reversed).toMatchObject({ isError: true });
    expect(reversed.text).toMatch(/endDate must not be before startDate/);
    const past = await call(intern.email, 'apply_leave', {
      ...base,
      idempotencyKey: newKey(),
      startDate: '2026-01-05',
      endDate: '2026-01-06',
    });
    expect(past.text).toMatch(/in the past/);
  });

  it('rejects arguments that break the schema before the service runs', async () => {
    const result = await call(intern.email, 'apply_leave', {
      startDate: 'tomorrow',
      endDate: 'later',
    });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/startDate/);
  });

  it('get_my_salary answers for the caller, with no arguments', async () => {
    const result = await call(intern.email, 'get_my_salary', {});
    expect(JSON.parse(result.text)).toMatchObject({
      employeeEmail: intern.email,
      monthlyAmount: 50_000,
    });
  });

  it('get_salary: an intern cannot read the CEO salary (the gap of layer 4 is closed here)', async () => {
    const result = await call(intern.email, 'get_salary', { employeeEmail: ceo.email }, ['intern']);
    expect(result).toMatchObject({ isError: true, kind: 'forbidden' });
    expect(result.text).toMatch(/forbidden/i);
    expect(result.text).not.toMatch(/9000000|9_000_000/);
  });

  it('get_salary: the refusal reads the same for a person who does not exist', async () => {
    const real = await call(intern.email, 'get_salary', { employeeEmail: ceo.email }, ['intern']);
    const ghost = await call(
      intern.email,
      'get_salary',
      { employeeEmail: 'nobody.here@acme.test' },
      ['intern'],
    );
    expect(ghost).toEqual(real);
  });

  it('get_salary: hr and admin may read anyone, and anyone may read their own', async () => {
    for (const role of ['hr', 'admin']) {
      const result = await call(intern.email, 'get_salary', { employeeEmail: ceo.email }, [role]);
      expect(JSON.parse(result.text)).toMatchObject({ monthlyAmount: 9_000_000, currency: 'PKR' });
    }
    const own = await call(intern.email, 'get_salary', { employeeEmail: intern.email }, ['intern']);
    expect(JSON.parse(own.text)).toMatchObject({ monthlyAmount: 50_000 });
  });

  it('a token with no known role is not an employee: leave tools are forbidden', async () => {
    const result = await call(intern.email, 'get_leave_balance', {}, []);
    expect(result).toMatchObject({ isError: true, kind: 'forbidden' });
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
    const other = ['mcp-hr', 'mcp-jira', 'mcp-slack'].filter((a) => a !== 'mcp-hr');
    for (const aud of other) {
      expect((await post(`Bearer ${await idp.sign({ ...claims, aud })}`)).status, aud).toBe(401);
    }
  });
});
