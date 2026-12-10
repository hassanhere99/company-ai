import { ApplyLeaveArgsSchema, GetLeaveBalanceArgsSchema } from '@company-ai/contracts';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TEST_REDIS_URL } from '../../../test/test-env.js';
import { createLogger } from '../../core/logger.js';
import { createRedis } from '../../core/redis.js';
import {
  startTestIssuer,
  TEST_API_CLIENT_ID,
  TEST_API_CLIENT_SECRET,
} from '@company-ai/oidc/testkit';
import { createTokenExchanger } from '../identity/index.js';
import { createToolsService } from './index.js';
import {
  errorResult,
  startFakeMcp,
  type FakeMcpServer,
  type FakeTool,
} from '../../../test/fake-mcp.js';
import type { ToolsService } from './index.js';

const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const redis = createRedis(TEST_REDIS_URL);
const idp = await startTestIssuer({
  allowedAudiences: ['mcp-hr', 'mcp-jira', 'mcp-slack'],
});
const tokens = createTokenExchanger({
  tokenUrl: idp.tokenUrl,
  clientId: TEST_API_CLIENT_ID,
  clientSecret: TEST_API_CLIENT_SECRET,
});
const userToken = await idp.userToken({
  sub: 'sara-sub',
  email: 'sara.khan@acme.test',
  roles: ['employee'],
});
afterAll(async () => {
  redis.disconnect();
  await idp.close();
});

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

const hrTools: FakeTool[] = [
  {
    name: 'get_leave_balance',
    readOnly: true,
    schema: GetLeaveBalanceArgsSchema,
    handler: () => ({ annual: 6 }),
  },
  {
    name: 'apply_leave',
    readOnly: false,
    schema: ApplyLeaveArgsSchema.extend({ idempotencyKey: z.string() }),
    handler: () => ({ requestId: 'r1' }),
  },
  { name: 'mystery' }, // no annotations at all
];

async function build(
  servers: { name: string; server: FakeMcpServer | { url: string } }[],
  options: Partial<Parameters<typeof createToolsService>[0]> = {},
): Promise<ToolsService> {
  const service = createToolsService({
    servers: servers.map((s) => ({ name: s.name, url: s.server.url, audience: 'mcp-hr' })),
    tokens,
    redis,
    logger,
    timeoutMs: 2000,
    outputMaxChars: 4000,
    confirmTtlSeconds: 300,
    retryMs: 100,
    discoveryTimeoutMs: 1000,
    ...options,
  });
  cleanup.push(() => service.stop());
  await service.start();
  return service;
}

async function fake(tools: FakeTool[] = hrTools, port = 0) {
  const server = await startFakeMcp(tools, { idp, port });
  cleanup.push(() => server.close());
  return server;
}

describe('discovery', () => {
  it('lists tools namespaced by server, with kind taken from the readOnlyHint', async () => {
    const hr = await fake();
    const tools = await build([{ name: 'hr', server: hr }]);

    expect(
      tools
        .definitions()
        .map((t) => t.name)
        .sort(),
    ).toEqual(['hr.apply_leave', 'hr.get_leave_balance', 'hr.mystery']);
    const kind = (name: string) => {
      const prepared = tools.prepare({ name, arguments: name === 'hr.apply_leave' ? valid : {} });
      if (!prepared.ready) throw new Error('not ready');
      return prepared.tool.kind;
    };
    const valid = { startDate: '2026-12-25', endDate: '2026-12-27', type: 'annual', reason: 'x' };
    expect(kind('hr.get_leave_balance')).toBe('read');
    expect(kind('hr.apply_leave')).toBe('write');
    expect(kind('hr.mystery')).toBe('write'); // no annotation: fail safe
    expect(tools.status()).toEqual([{ name: 'hr', ok: true, toolCount: 3 }]);
    // kindOf is how the router counts the read and write tools a user is shown
    expect(
      ['hr.get_leave_balance', 'hr.apply_leave', 'hr.mystery', 'hr.nope'].map((name) =>
        tools.kindOf(name),
      ),
    ).toEqual(['read', 'write', 'write', undefined]);
  });

  it('never shows the model the idempotency key', async () => {
    const tools = await build([{ name: 'hr', server: await fake() }]);
    const apply = tools.definitions().find((t) => t.name === 'hr.apply_leave');
    const schema = apply?.parameters as { properties: object; required: string[] };
    expect(Object.keys(schema.properties).sort()).toEqual([
      'endDate',
      'reason',
      'startDate',
      'type',
    ]);
    expect(schema.required).not.toContain('idempotencyKey');
    expect(JSON.stringify(schema)).not.toContain('$schema');
  });

  it('starts without a server that is down, reports it, and picks it up when it appears', async () => {
    const live = await fake([{ name: 'ping', readOnly: true }]);
    // Reserve a port, then free it: nothing listens there yet.
    const spare = await startFakeMcp([], { idp });
    const { port, url } = spare;
    await spare.close();

    const tools = await build([
      { name: 'live', server: live },
      { name: 'hr', server: { url } },
    ]);
    expect(tools.definitions().map((t) => t.name)).toEqual(['live.ping']);
    expect(tools.status()).toEqual([
      { name: 'live', ok: true, toolCount: 1 },
      { name: 'hr', ok: false, toolCount: 0 },
    ]);

    await fake(hrTools, port); // the HR server comes up
    await expect
      .poll(() => tools.status().find((s) => s.name === 'hr')?.ok, { timeout: 3000 })
      .toBe(true);
    expect(tools.definitions().map((t) => t.name)).toContain('hr.apply_leave');
  });

  it("treats a server that rejects the API's discovery token as down", async () => {
    const hr = await fake();
    const tools = await build([{ name: 'hr', server: hr }], {
      tokens: {
        forService: () => idp.sign({ sub: 'x', aud: 'mcp-nope' }),
        forUser: () => idp.sign({ sub: 'x', aud: 'mcp-nope' }),
      },
    });
    expect(tools.definitions()).toEqual([]);
    expect(tools.status()).toEqual([{ name: 'hr', ok: false, toolCount: 0 }]);
  });
});

describe('discovery: names that can go to a model', () => {
  const remote = (name: string) => ({
    name,
    description: '',
    inputSchema: { type: 'object' as const },
    readOnlyHint: true,
  });
  const withTools = (names: string[], server = 'hr') =>
    build([{ name: server, server: { url: 'http://unused.invalid/mcp' } }], {
      connector: {
        listTools: () => Promise.resolve(names.map(remote)),
        callTool: () => Promise.reject(new Error('not called')),
      },
    });

  it('keeps usable tools and skips, one by one, those whose wire name is invalid', async () => {
    const tools = await withTools([
      'get_leave_balance',
      'has.dot',
      'has space',
      'x'.repeat(62), // "hr__" + 62 characters is over 64
      'ok-name',
    ]);
    expect(tools.definitions().map((t) => t.name)).toEqual(['hr.get_leave_balance', 'hr.ok-name']);
    expect(tools.status()).toEqual([{ name: 'hr', ok: true, toolCount: 2 }]);
  });

  it('skips a server whose tools would be ambiguous on the wire', async () => {
    // "hr_" + "leave" and "hr" + "_leave" would both be "hr___leave" on the wire.
    expect((await withTools(['leave'], 'hr_')).definitions()).toEqual([]);
    expect((await withTools(['leave'], 'h__r')).definitions()).toEqual([]);
    expect((await withTools(['_leave'], 'hr')).definitions().map((t) => t.name)).toEqual([
      'hr._leave',
    ]);
  });

  it('skips a second tool that would collide with the first', async () => {
    const tools = await withTools(['dup', 'other', 'dup']);
    expect(tools.definitions().map((t) => t.name)).toEqual(['hr.dup', 'hr.other']);
  });
});

describe('prepare: checks before anything is called', () => {
  it('answers an unknown tool with the list of real ones', async () => {
    const tools = await build([{ name: 'hr', server: await fake() }]);
    const prepared = tools.prepare({ name: 'apply_leave', arguments: {} });
    expect(prepared).toMatchObject({
      ready: false,
      outcome: { failure: 'unknown_tool', isError: true },
    });
    if (prepared.ready) throw new Error('unreachable');
    expect(prepared.outcome.content).toContain('hr__apply_leave'); // the name the model knows
  });

  it('validates arguments with the shared zod schema and says what is wrong', async () => {
    const hr = await fake();
    const tools = await build([{ name: 'hr', server: hr }]);
    const prepared = tools.prepare({
      name: 'hr.apply_leave',
      arguments: { startDate: '25 Dec', endDate: '2026-12-27', type: 'holiday' },
    });
    if (prepared.ready) throw new Error('should have been rejected');
    expect(prepared.outcome.failure).toBe('invalid_arguments');
    expect(prepared.outcome.content).toMatch(/startDate: must be a date written as YYYY-MM-DD/);
    expect(prepared.outcome.content).toMatch(/type:/);
    expect(prepared.outcome.content).toMatch(/reason:/);
    expect(hr.calls).toEqual([]); // nothing was sent
  });

  it('drops arguments the schema does not know (the model cannot smuggle an idempotency key)', async () => {
    const tools = await build([{ name: 'hr', server: await fake() }]);
    const prepared = tools.prepare({
      name: 'hr.apply_leave',
      arguments: {
        startDate: '2026-12-25',
        endDate: '2026-12-27',
        type: 'annual',
        reason: 'x',
        idempotencyKey: 'mine',
      },
    });
    if (!prepared.ready) throw new Error('not ready');
    expect(prepared.args).not.toHaveProperty('idempotencyKey');
  });
});

describe('run', () => {
  const run = async (
    tools: ToolsService,
    name: string,
    args: Record<string, unknown> = {},
    extra = {},
  ) => {
    const prepared = tools.prepare({ name, arguments: args });
    if (!prepared.ready) throw new Error('not ready');
    return tools.run(prepared.tool, prepared.args, { userToken, ...extra });
  };

  it('calls the tool as the user, adds the idempotency key, and summarizes without the data', async () => {
    const hr = await fake();
    const tools = await build([{ name: 'hr', server: hr }]);
    const valid = { startDate: '2026-12-25', endDate: '2026-12-27', type: 'annual', reason: 'x' };

    const result = await run(tools, 'hr.apply_leave', valid, { idempotencyKey: 'approval-1234' });

    expect(result).toMatchObject({ isError: false, content: '{"requestId":"r1"}' });
    expect(result.summary).toBe('Completed (18 characters returned).');
    expect(result.summary).not.toContain('r1');
    expect(hr.calls).toMatchObject([
      {
        tool: 'apply_leave',
        args: { ...valid, idempotencyKey: 'approval-1234' },
        email: 'sara.khan@acme.test',
      },
    ]);
  });

  it('returns a tool error as a result for the model', async () => {
    const server = await fake([
      {
        name: 'boom',
        readOnly: true,
        handler: () => errorResult('Not enough annual leave: 3 requested, 2 remaining.'),
      },
    ]);
    const result = await run(await build([{ name: 'x', server }]), 'x.boom');
    expect(result).toMatchObject({
      isError: true,
      failure: 'tool_error',
      content: 'Not enough annual leave: 3 requested, 2 remaining.',
      summary: 'The tool reported an error.',
    });
  });

  it('cuts a long output and says so', async () => {
    const server = await fake([
      { name: 'big', readOnly: true, handler: () => ({ rows: 'x'.repeat(5000) }) },
    ]);
    const tools = await build([{ name: 'x', server }], { outputMaxChars: 300 });
    const result = await run(tools, 'x.big');
    expect(result.isError).toBe(false);
    expect(result.content.length).toBeLessThan(400);
    expect(result.content).toMatch(/\[output truncated: \d+ more characters not shown\]$/);
  });

  it('times out a hung tool and tells the model, warning that a write may have happened', async () => {
    const hang = () => new Promise<never>(() => undefined);
    const server = await fake([
      { name: 'slow_read', readOnly: true, handler: hang },
      { name: 'slow_write', readOnly: false, handler: hang },
    ]);
    const tools = await build([{ name: 'x', server }], { timeoutMs: 150 });

    const started = Date.now();
    const read = await run(tools, 'x.slow_read');
    const write = await run(tools, 'x.slow_write');
    expect(Date.now() - started).toBeLessThan(2000);
    expect(read).toMatchObject({ isError: true, failure: 'timeout' });
    expect(read.content).toMatch(/timed out after 150 ms/);
    expect(write.content).toMatch(/may or may not have been carried out/);
  });

  it('says "not available" when the server is gone, without leaking its address', async () => {
    const server = await fake();
    const tools = await build([{ name: 'hr', server }]);
    await server.close();
    const result = await run(tools, 'hr.get_leave_balance');
    expect(result).toMatchObject({ isError: true, failure: 'unavailable' });
    expect(result.content).not.toMatch(/127\.0\.0\.1|ECONNREFUSED|\d{4,5}/);
  });
});

describe('pending actions', () => {
  const make = (ttlSeconds = 300) => {
    const service = createToolsService({
      servers: [],
      tokens,
      redis,
      logger,
      timeoutMs: 1000,
      outputMaxChars: 1000,
      confirmTtlSeconds: ttlSeconds,
      retryMs: 1000,
    });
    return { pending: service.pending };
  };

  const save = {
    userId: 'u1',
    conversationId: 'c1',
    tool: 'hr.apply_leave',
    args: { b: 2, a: 1 },
    payload: { step: 3 },
  };

  it('hands the action over exactly once and then says it was already used', async () => {
    const { pending } = make();
    const { actionId, expiresAt } = await pending.create(save);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());

    const first = await pending.consume(actionId, 'u1');
    expect(first).toEqual({ status: 'ok', action: { actionId, ...save } });
    expect(await pending.consume(actionId, 'u1')).toEqual({ status: 'already_used' });
  });

  it('lets exactly one of many concurrent consumers win', async () => {
    const { pending } = make();
    const { actionId } = await pending.create(save);
    const results = await Promise.all(
      Array.from({ length: 25 }, () => pending.consume(actionId, 'u1')),
    );
    expect(results.filter((r) => r.status === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'already_used')).toHaveLength(24);
  });

  it('does not hand it to another user, and does not use it up for the owner', async () => {
    const { pending } = make();
    const { actionId } = await pending.create(save);
    expect(await pending.consume(actionId, 'someone-else')).toEqual({ status: 'not_found' });
    expect((await pending.consume(actionId, 'u1')).status).toBe('ok');
    // The usage marker is the owner's: a stranger still learns nothing.
    expect(await pending.consume(actionId, 'someone-else')).toEqual({ status: 'not_found' });
  });

  it('peek tells the owner which conversation an action belongs to, without using the action up', async () => {
    const { pending } = make();
    const { actionId } = await pending.create(save);
    expect(await pending.peek(actionId, 'u1')).toEqual({ conversationId: 'c1' });
    expect(await pending.peek(actionId, 'u1')).toEqual({ conversationId: 'c1' }); // still there
    expect((await pending.consume(actionId, 'u1')).status).toBe('ok');
    expect(await pending.peek(actionId, 'u1')).toBeUndefined(); // used up now
  });

  it('peek says nothing to another user, about an unknown id, or about a damaged record', async () => {
    const { pending } = make();
    const { actionId } = await pending.create(save);
    expect(await pending.peek(actionId, 'someone-else')).toBeUndefined();
    expect(await pending.peek('11111111-1111-4111-8111-111111111111', 'u1')).toBeUndefined();
    await redis.set(`tools:pending:${actionId}`, 'not json', 'EX', 60);
    expect(await pending.peek(actionId, 'u1')).toBeUndefined();
  });

  it('forgets an action after its time to live', async () => {
    const { pending } = make(1);
    const { actionId } = await pending.create(save);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(await pending.consume(actionId, 'u1')).toEqual({ status: 'not_found' });
  });

  it('knows nothing about an id it never saw', async () => {
    const { pending } = make();
    expect(await pending.consume('11111111-1111-4111-8111-111111111111', 'u1')).toEqual({
      status: 'not_found',
    });
  });

  it('refuses an action whose arguments were changed in the store after the human was asked', async () => {
    const { pending } = make();
    const { actionId } = await pending.create(save);
    const key = `tools:pending:${actionId}`;
    const stored = JSON.parse((await redis.get(key)) ?? '{}') as { args: object };
    stored.args = { a: 999, b: 2 };
    await redis.set(key, JSON.stringify(stored), 'EX', 60);
    expect(await pending.consume(actionId, 'u1')).toEqual({ status: 'not_found' });
  });
});
