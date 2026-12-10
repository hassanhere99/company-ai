import { randomUUID } from 'node:crypto';
import type { SseEvent } from '@company-ai/contracts';
import { ApplyLeaveArgsSchema, GetLeaveBalanceArgsSchema } from '@company-ai/contracts';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from '../../../test/test-env.js';
import { createDb } from '../../core/db.js';
import { createHttpApp } from '../../core/http.js';
import { createLogger } from '../../core/logger.js';
import { createRedis } from '../../core/redis.js';
import { createConversationsService } from '../conversations/index.js';
import { createTokenVerifier } from '@company-ai/oidc';
import {
  startTestIssuer,
  TEST_API_CLIENT_ID,
  TEST_API_CLIENT_SECRET,
} from '@company-ai/oidc/testkit';
import { createOidcIdentity, createTokenExchanger } from '../identity/index.js';
import { createFakeProvider, type FakeRule, type LLMProvider } from '../llm/index.js';
import { createPromptsService } from '../prompts/index.js';
import { createToolsService } from '../tools/index.js';
import { startFakeMcp, type FakeMcpServer, type FakeTool } from '../../../test/fake-mcp.js';
import {
  answerOf,
  chatEvents,
  confirm,
  confirmationOf,
  confirmEvents,
  doneOf,
  parseSse,
  permissiveAuth,
  post,
  recordingAudit,
  testGuardrails,
  withoutMarkers,
  testRouterConfig,
} from './chat.testkit.js';
import { createChatRoutes, createChatService } from './index.js';
import { fileURLToPath } from 'node:url';

const { db, close } = createDb(TEST_DATABASE_URL);
const redis = createRedis(TEST_REDIS_URL);
const conversations = createConversationsService({ db });
const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const prompts = createPromptsService({
  dir: fileURLToPath(new URL('../prompts/templates', import.meta.url)),
  version: 'v3',
});
const idp = await startTestIssuer();
const exchanger = createTokenExchanger({
  tokenUrl: idp.tokenUrl,
  clientId: TEST_API_CLIENT_ID,
  clientSecret: TEST_API_CLIENT_SECRET,
});
afterAll(async () => {
  await idp.close();
  redis.disconnect();
  await close();
});

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

const leave = { startDate: '2026-12-25', endDate: '2026-12-27', type: 'annual', reason: 'family' };

/** An MCP "HR server" whose apply_leave remembers what it was asked, keyed by idempotency key. */
function hrServer(extra: FakeTool[] = []) {
  const rows = new Map<string, Record<string, unknown>>();
  const tools: FakeTool[] = [
    {
      name: 'get_leave_balance',
      readOnly: true,
      schema: GetLeaveBalanceArgsSchema,
      handler: () => ({ annual: 6, sick: 5, casual: 2 }),
    },
    {
      name: 'apply_leave',
      readOnly: false,
      schema: ApplyLeaveArgsSchema.extend({ idempotencyKey: z.string() }),
      handler: (args) => {
        const key = String(args.idempotencyKey);
        if (!rows.has(key)) rows.set(key, { requestId: `req-${rows.size + 1}`, ...args });
        return rows.get(key);
      },
    },
    ...extra,
  ];
  return { rows, tools };
}

interface Options {
  fake: LLMProvider;
  servers: { name: string; server: FakeMcpServer }[];
  toolsOptions?: Partial<Parameters<typeof createToolsService>[0]>;
  maxToolIterations?: number;
}

async function setup({ fake, servers, toolsOptions, maxToolIterations = 5 }: Options) {
  const tools = createToolsService({
    servers: servers.map((s) => ({ name: s.name, url: s.server.url, audience: 'mcp-hr' })),
    tokens: exchanger,
    redis,
    logger,
    timeoutMs: 2000,
    outputMaxChars: 4000,
    confirmTtlSeconds: 300,
    retryMs: 60_000,
    discoveryTimeoutMs: 1000,
    ...toolsOptions,
  });
  cleanup.push(() => tools.stop());
  await tools.start();

  /** An app acting as one user. Several can share the same tools, like real users do. */
  const appFor = (userId = `user-${randomUUID()}`, email = 'dev.user@acme.test') => {
    const app = createHttpApp(logger);
    app.use(
      '/chat/*',
      createOidcIdentity({
        verifier: createTokenVerifier({
          issuer: idp.issuer,
          audience: 'company-ai-api',
          jwksUrl: idp.jwksUrl,
        }),
      }),
    );
    // Every request carries this user's API token, as a logged-in browser's would.
    const token = idp.userToken({ sub: userId, name: 'Dev User', email, roles: ['intern'] });
    app.route(
      '/chat',
      createChatRoutes(
        createChatService({
          llm: fake,
          conversations,
          smallModel: 'small-model',
          bigModel: 'big-model',
          routerConfig: testRouterConfig,
          tools,
          auth: permissiveAuth,
          audit: recordingAudit(),
          guardrails: testGuardrails(),
          maxToolIterations,
          prompts,
          rag: { retrieve: () => Promise.resolve([]) },
          persona: { company: 'Acme', assistantName: 'Acme Assistant' },
          contextBudgetTokens: 6000,
          now: () => new Date('2026-12-10T09:30:00Z'),
        }),
      ),
    );
    const withToken = {
      request: async (path: string, init: RequestInit) =>
        app.request(path, {
          ...init,
          headers: {
            ...(init.headers as Record<string, string>),
            authorization: `Bearer ${await token}`,
          },
        }),
    };
    return { app: withToken, userId };
  };
  return { tools, appFor };
}

async function startHr(extra: FakeTool[] = [], port = 0) {
  const hr = hrServer(extra);
  const server = await startFakeMcp(hr.tools, { idp, port });
  cleanup.push(() => server.close());
  return { ...hr, server };
}

/** What the model reads from the last message: tool data, without the markers that wrap it. */
const lastContent = (req: { messages: { content: string }[] }) =>
  withoutMarkers(req.messages.at(-1)?.content ?? '');
const names = (events: SseEvent[]) => events.map((e) => e.event);

/** Rules for a model that asks for the leave balance, then reads the tool result out loud. */
const balanceRule: FakeRule = {
  when: 'leaves bachi',
  toolCalls: [{ name: 'hr__get_leave_balance', arguments: {} }],
  reply: (req) => `Aapki leaves: ${lastContent(req)}`,
};

/** Rules for a model that proposes applying leave, then reports what the tool said. */
const applyRule: FakeRule = {
  when: 'leave apply karo',
  toolCalls: [{ name: 'hr__apply_leave', arguments: leave }],
  reply: (req) => `Result: ${lastContent(req)}`,
};

describe('a read tool, end to end', () => {
  it('"meri kitni leaves bachi hain": the model calls hr.get_leave_balance, gets the data, answers', async () => {
    const hr = await startHr();
    const fake = createFakeProvider({ rules: [balanceRule] });
    const { appFor } = await setup({ fake, servers: [{ name: 'hr', server: hr.server }] });
    const { app, userId } = appFor();

    const events = await chatEvents(app, { message: 'meri kitni leaves bachi hain' });

    expect(names(events)).toEqual([
      'tool_call',
      'tool_result',
      ...Array.from({ length: events.length - 3 }, () => 'token'),
      'done',
    ]);
    expect(events[0]).toMatchObject({
      event: 'tool_call',
      data: { name: 'hr.get_leave_balance', arguments: {} },
    });
    // The client gets a summary, not the numbers: those reach the user through the model's answer.
    const result = events[1];
    expect(result).toMatchObject({ event: 'tool_result', data: { isError: false } });
    expect(JSON.stringify(result)).not.toContain('annual');
    expect(answerOf(events)).toBe('Aapki leaves: {"annual":6,"sick":5,"casual":2}');

    // Tools were offered, so the big model was used, with the tool result in the second request.
    expect(fake.calls.map((c) => c.model)).toEqual(['big-model', 'big-model']);
    expect(fake.calls[0]?.tools?.map((t) => t.name).sort()).toEqual([
      'hr__apply_leave',
      'hr__get_leave_balance',
    ]);
    expect(fake.calls[1]?.messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
    expect(fake.calls[1]?.messages[3]).toMatchObject({ toolName: 'hr__get_leave_balance' });
    // It acted as the caller.
    expect(hr.server.calls).toMatchObject([
      { tool: 'get_leave_balance', args: {}, email: 'dev.user@acme.test' },
    ]);

    // The calls and results are stored as messages, in order, through the conversations API.
    const stored = await conversations.loadHistory(userId, doneOf(events).conversationId);
    expect(stored.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(stored[1]?.toolCalls).toMatchObject([{ name: 'hr.get_leave_balance' }]);
    expect(stored[2]).toMatchObject({
      toolName: 'hr.get_leave_balance',
      toolCallId: stored[1]?.toolCalls?.[0]?.id,
    });
    expect(stored[3]?.content).toBe('Aapki leaves: {"annual":6,"sick":5,"casual":2}');
  });

  it('replays stored tool messages to the model on the next turn', async () => {
    const hr = await startHr();
    const fake = createFakeProvider({ rules: [balanceRule] });
    const { appFor } = await setup({ fake, servers: [{ name: 'hr', server: hr.server }] });
    const { app } = appFor();
    const first = doneOf(await chatEvents(app, { message: 'meri kitni leaves bachi hain' }));
    await chatEvents(app, { message: 'thanks', conversationId: first.conversationId });
    const roles = fake.calls.at(-1)?.messages.map((m) => m.role);
    expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'user']);
  });
});

describe('a write tool needs a human', () => {
  it('stops with confirmation_required, runs nothing, and ends the stream without done', async () => {
    const hr = await startHr();
    const fake = createFakeProvider({ rules: [applyRule] });
    const { appFor } = await setup({ fake, servers: [{ name: 'hr', server: hr.server }] });
    const { app, userId } = appFor();

    const res = await post(app, { message: '25-27 Dec leave apply karo' });
    const events = parseSse(await res.text());

    expect(names(events)).toEqual(['tool_call', 'confirmation_required']);
    const ask = confirmationOf(events);
    expect(ask).toMatchObject({ tool: 'hr.apply_leave' });
    expect(ask.argsSummary).toContain('startDate=2026-12-25');
    expect(ask.argsSummary).toContain('reason=family');
    expect(new Date(ask.expiresAt).getTime()).toBeGreaterThan(Date.now());
    expect(hr.server.calls).toEqual([]); // nothing was done
    expect(fake.calls).toHaveLength(1); // the model was not asked again
    // The question is stored; the tool call is not (it never happened).
    const history = await conversations.loadHistory(
      userId,
      res.headers.get('x-conversation-id') ?? '',
    );
    expect(history.map((m) => m.role)).toEqual(['user']);
    // The action waits in Redis, bound to this user and conversation, with a 5 minute life.
    const ttl = await redis.ttl(`tools:pending:${ask.actionId}`);
    expect(ttl).toBeGreaterThan(290);
    expect(ttl).toBeLessThanOrEqual(300);
  });

  it('approve: runs the tool once with the approval id as idempotency key, then streams the answer', async () => {
    const hr = await startHr();
    const fake = createFakeProvider({ rules: [applyRule] });
    const { appFor } = await setup({ fake, servers: [{ name: 'hr', server: hr.server }] });
    const { app, userId } = appFor();
    const first = await post(app, { message: '25-27 Dec leave apply karo' });
    const ask = confirmationOf(parseSse(await first.text()));

    const events = await confirmEvents(app, { actionId: ask.actionId, approve: true });

    expect(names(events).filter((n) => n !== 'token')).toEqual(['tool_result', 'done']);
    expect(hr.server.calls).toHaveLength(1);
    expect(hr.server.calls[0]).toMatchObject({
      tool: 'apply_leave',
      args: { ...leave, idempotencyKey: ask.actionId },
      email: 'dev.user@acme.test',
    });
    expect(hr.rows.size).toBe(1);
    expect(answerOf(events)).toMatch(/^Result: .*"requestId":"req-1"/);
    // Now it is stored, in order.
    const history = await conversations.loadHistory(userId, doneOf(events).conversationId);
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(history[1]?.toolCalls?.[0]).toMatchObject({ name: 'hr.apply_leave', arguments: leave });
    // The model saw the whole conversation, including the original question.
    expect(fake.calls[1]?.messages.map((m) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
    expect(fake.calls[1]?.model).toBe('big-model');
  });

  it('reject: nothing runs, and the model is told the user declined', async () => {
    const hr = await startHr();
    const fake = createFakeProvider({
      rules: [
        {
          ...applyRule,
          reply: (req) =>
            lastContent(req).includes('declined') ? 'Theek hai, nahi kar raha.' : 'applied?',
        },
      ],
    });
    const { appFor } = await setup({ fake, servers: [{ name: 'hr', server: hr.server }] });
    const { app, userId } = appFor();
    const ask = confirmationOf(
      parseSse(await (await post(app, { message: '25-27 Dec leave apply karo' })).text()),
    );

    const events = await confirmEvents(app, { actionId: ask.actionId, approve: false });

    expect(answerOf(events)).toBe('Theek hai, nahi kar raha.');
    expect(events.find((e) => e.event === 'tool_result')).toMatchObject({
      data: { isError: true },
    });
    expect(hr.server.calls).toEqual([]);
    expect(fake.calls[1]?.messages.at(-1)?.content).toMatch(/user declined this action/);
    const history = await conversations.loadHistory(userId, doneOf(events).conversationId);
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
  });

  it('an action can be answered once: a second answer is 409, and runs nothing again', async () => {
    const hr = await startHr();
    const { appFor } = await setup({
      fake: createFakeProvider({ rules: [applyRule] }),
      servers: [{ name: 'hr', server: hr.server }],
    });
    const { app } = appFor();
    const ask = confirmationOf(
      parseSse(await (await post(app, { message: '25-27 Dec leave apply karo' })).text()),
    );
    await confirmEvents(app, { actionId: ask.actionId, approve: true });

    const again = await confirm(app, { actionId: ask.actionId, approve: true });
    expect(again.status).toBe(409);
    expect((await confirm(app, { actionId: ask.actionId, approve: false })).status).toBe(409);
    expect(hr.server.calls).toHaveLength(1);
  });

  it('double click: 10 concurrent approvals run the tool exactly once', async () => {
    const hr = await startHr();
    const { appFor } = await setup({
      fake: createFakeProvider({ rules: [applyRule] }),
      servers: [{ name: 'hr', server: hr.server }],
    });
    const { app } = appFor();
    const ask = confirmationOf(
      parseSse(await (await post(app, { message: '25-27 Dec leave apply karo' })).text()),
    );

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => confirm(app, { actionId: ask.actionId, approve: true })),
    );
    await Promise.all(responses.map((r) => r.text()));

    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([200, ...Array.from({ length: 9 }, () => 409)]);
    expect(hr.server.calls).toHaveLength(1);
    expect(hr.rows.size).toBe(1);
  });

  it('an expired action is 404 and nothing runs', async () => {
    const hr = await startHr();
    const { appFor } = await setup({
      fake: createFakeProvider({ rules: [applyRule] }),
      servers: [{ name: 'hr', server: hr.server }],
      toolsOptions: { confirmTtlSeconds: 1 },
    });
    const { app } = appFor();
    const ask = confirmationOf(
      parseSse(await (await post(app, { message: '25-27 Dec leave apply karo' })).text()),
    );
    await new Promise((resolve) => setTimeout(resolve, 1300));

    const res = await confirm(app, { actionId: ask.actionId, approve: true });
    expect(res.status).toBe(404);
    expect(hr.server.calls).toEqual([]);
  });

  it('another user cannot confirm (404) and cannot use it up for its owner', async () => {
    const hr = await startHr();
    const { appFor } = await setup({
      fake: createFakeProvider({ rules: [applyRule] }),
      servers: [{ name: 'hr', server: hr.server }],
    });
    const owner = appFor();
    const stranger = appFor(undefined, 'intruder@acme.test');
    const ask = confirmationOf(
      parseSse(await (await post(owner.app, { message: '25-27 Dec leave apply karo' })).text()),
    );

    const attempt = await confirm(stranger.app, { actionId: ask.actionId, approve: true });
    expect(attempt.status).toBe(404);
    expect(await attempt.text()).not.toContain('apply_leave');
    expect(hr.server.calls).toEqual([]);

    const events = await confirmEvents(owner.app, { actionId: ask.actionId, approve: true });
    expect(names(events)).toContain('done');
    expect(hr.server.calls).toHaveLength(1);
  });

  it('rejects a malformed confirm and an unknown action id', async () => {
    const hr = await startHr();
    const { appFor } = await setup({
      fake: createFakeProvider(),
      servers: [{ name: 'hr', server: hr.server }],
    });
    const { app } = appFor();
    expect((await confirm(app, { actionId: 'nope', approve: true })).status).toBe(400);
    expect((await confirm(app, { actionId: randomUUID(), approve: 'yes' })).status).toBe(400);
    expect((await confirm(app, { actionId: randomUUID(), approve: true })).status).toBe(404);
  });

  it('with a read and a write in one model reply: the read runs, then the write waits; both are stored in order', async () => {
    const hr = await startHr();
    const fake = createFakeProvider({
      rules: [
        {
          when: 'balance aur apply',
          toolCalls: [
            { name: 'hr__get_leave_balance', arguments: {} },
            { name: 'hr__apply_leave', arguments: leave },
          ],
          reply: 'Ho gaya.',
        },
      ],
    });
    const { appFor } = await setup({ fake, servers: [{ name: 'hr', server: hr.server }] });
    const { app, userId } = appFor();

    const first = parseSse(await (await post(app, { message: 'balance aur apply karo' })).text());
    expect(names(first)).toEqual([
      'tool_call',
      'tool_result',
      'tool_call',
      'confirmation_required',
    ]);
    expect(hr.server.calls.map((c) => c.tool)).toEqual(['get_leave_balance']);

    const events = await confirmEvents(app, {
      actionId: confirmationOf(first).actionId,
      approve: true,
    });
    expect(names(events).filter((n) => n !== 'token')).toEqual(['tool_result', 'done']);
    const history = await conversations.loadHistory(userId, doneOf(events).conversationId);
    expect(history.map((m) => [m.role, m.toolName ?? null])).toEqual([
      ['user', null],
      ['assistant', null],
      ['tool', 'hr.get_leave_balance'],
      ['tool', 'hr.apply_leave'],
      ['assistant', null],
    ]);
  });
});

describe('the model gets tool problems back as results, and recovers', () => {
  it('invalid arguments: no confirmation is asked, the model reads the error and tries again', async () => {
    const hr = await startHr();
    const fake = createFakeProvider({
      rules: [
        {
          when: 'leave apply karo',
          toolCalls: (req) =>
            req.messages.at(-1)?.role === 'tool'
              ? lastContent(req).includes('Invalid arguments')
                ? [{ name: 'hr__apply_leave', arguments: leave }] // fixed
                : []
              : [{ name: 'hr__apply_leave', arguments: { ...leave, startDate: '25 Dec' } }], // wrong
          reply: 'unused',
        },
      ],
    });
    const { appFor } = await setup({ fake, servers: [{ name: 'hr', server: hr.server }] });
    const { app } = appFor();

    const events = parseSse(
      await (await post(app, { message: '25-27 Dec leave apply karo' })).text(),
    );

    expect(names(events)).toEqual([
      'tool_call',
      'tool_result',
      'tool_call',
      'confirmation_required',
    ]);
    expect(events[1]).toMatchObject({ data: { isError: true } });
    const seen = fake.calls[1]?.messages.at(-1);
    expect(seen).toMatchObject({ role: 'tool' });
    expect(seen?.content).toMatch(
      /Invalid arguments for hr__apply_leave: startDate: must be a date written as YYYY-MM-DD/,
    );
    expect(hr.server.calls).toEqual([]); // the bad call never reached the server
    expect(confirmationOf(events).argsSummary).toContain('startDate=2026-12-25');
  });

  it('an unknown tool name: the model is told which tools exist', async () => {
    const hr = await startHr();
    const fake = createFakeProvider({
      rules: [
        {
          when: 'balance',
          toolCalls: [{ name: 'apply_leave', arguments: {} }],
          reply: (req) => lastContent(req),
        },
      ],
    });
    const { appFor } = await setup({ fake, servers: [{ name: 'hr', server: hr.server }] });
    const events = await chatEvents(appFor().app, { message: 'balance' });
    expect(answerOf(events)).toMatch(
      /There is no tool called "apply_leave"\. Available tools: .*hr__apply_leave/,
    );
    expect(names(events).at(-1)).toBe('done');
  });

  it('a tool that hangs is cut off after the timeout and reported to the model', async () => {
    const hr = await startHr([
      {
        name: 'get_salary',
        readOnly: true,
        schema: z.object({ employeeEmail: z.string() }),
        handler: () => new Promise(() => undefined),
      },
    ]);
    const fake = createFakeProvider({
      rules: [
        {
          when: 'salary',
          toolCalls: [{ name: 'hr__get_salary', arguments: { employeeEmail: 'a@acme.test' } }],
          reply: (req) => `Tool said: ${lastContent(req)}`,
        },
      ],
    });
    const { appFor } = await setup({
      fake,
      servers: [{ name: 'hr', server: hr.server }],
      toolsOptions: { timeoutMs: 200 },
    });
    const started = Date.now();
    const events = await chatEvents(appFor().app, { message: 'salary?' });

    expect(Date.now() - started).toBeLessThan(3000);
    expect(events.find((e) => e.event === 'tool_result')).toMatchObject({
      data: { isError: true, result: 'The tool took too long to answer.' },
    });
    expect(answerOf(events)).toMatch(/Tool said: Tool hr__get_salary timed out after 200 ms/);
    expect(names(events).at(-1)).toBe('done');
  });

  it('cuts huge tool output before it goes to the model, with a marker', async () => {
    const hr = await startHr([
      { name: 'dump', readOnly: true, handler: () => ({ rows: 'x'.repeat(20_000) }) },
    ]);
    const fake = createFakeProvider({
      rules: [
        {
          when: 'dump',
          toolCalls: [{ name: 'hr__dump', arguments: {} }],
          reply: (req) => lastContent(req),
        },
      ],
    });
    const { appFor } = await setup({
      fake,
      servers: [{ name: 'hr', server: hr.server }],
      toolsOptions: { outputMaxChars: 500 },
    });
    const events = await chatEvents(appFor().app, { message: 'dump' });
    const answer = answerOf(events);
    expect(answer.length).toBeLessThan(700);
    expect(answer).toMatch(/\[output truncated: \d+ more characters not shown\]$/);
    // ...and the user's client got only the summary, never the data.
    expect(JSON.stringify(events.find((e) => e.event === 'tool_result'))).not.toContain('xxxx');
  });

  it('stops a model that never stops calling tools after TOOL_MAX_ITERATIONS model calls', async () => {
    const hr = await startHr();
    const fake = createFakeProvider({
      rules: [
        {
          when: 'loop',
          toolCalls: () => [{ name: 'hr__get_leave_balance', arguments: {} }],
          reply: 'never',
        },
      ],
    });
    const { appFor } = await setup({
      fake,
      servers: [{ name: 'hr', server: hr.server }],
      maxToolIterations: 3,
    });
    const { app, userId } = appFor();
    const res = await post(app, { message: 'loop forever' });
    const events = parseSse(await res.text());

    expect(fake.calls).toHaveLength(3);
    expect(hr.server.calls).toHaveLength(3);
    expect(events.at(-1)).toMatchObject({ event: 'error', data: { code: 'tool_loop_limit' } });
    expect(names(events)).not.toContain('done');
    // What happened is still on record.
    const history = await conversations.loadHistory(
      userId,
      res.headers.get('x-conversation-id') ?? '',
    );
    expect(history.map((m) => m.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
      'tool',
    ]);
  });
});

describe('without any tool server', () => {
  it('stays a plain Q&A: the small model, no tools offered, no tool events', async () => {
    const fake = createFakeProvider();
    const { appFor, tools } = await setup({ fake, servers: [] });
    const events = await chatEvents(appFor().app, { message: 'hello' });
    expect(fake.calls[0]).toMatchObject({ model: 'small-model' });
    expect(fake.calls[0]?.tools).toBeUndefined();
    expect(names(events).at(-1)).toBe('done');
    expect(tools.definitions()).toEqual([]);
  });

  it('a server that was down at startup: the chat works without its tools', async () => {
    const dead = await startFakeMcp([], { idp });
    await dead.close();
    const fake = createFakeProvider();
    const { appFor, tools } = await setup({ fake, servers: [{ name: 'hr', server: dead }] });
    const events = await chatEvents(appFor().app, { message: 'hello' });
    expect(tools.status()).toEqual([{ name: 'hr', ok: false, toolCount: 0 }]);
    expect(fake.calls[0]).toMatchObject({ model: 'small-model' });
    expect(fake.calls[0]?.tools).toBeUndefined();
    expect(names(events).at(-1)).toBe('done');
  });
});
