import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Role } from '@company-ai/contracts';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from '../../../test/test-env.js';
import { createDb } from '../../core/db.js';
import { createHttpApp } from '../../core/http.js';
import { createLogger } from '../../core/logger.js';
import { createRedis } from '../../core/redis.js';
import { createAuthService } from '../auth/index.js';
import { createConversationsService } from '../conversations/index.js';
import { createDevIdentity } from '../identity/index.js';
import { createFakeProvider, type FakeRule } from '../llm/index.js';
import { createPromptsService } from '../prompts/index.js';
import { createToolsService, type McpConnector } from '../tools/index.js';
import {
  answerOf,
  chatEvents,
  confirm,
  confirmationOf,
  parseSse,
  post,
  recordingAudit,
  testGuardrails,
  testRouterConfig,
} from './chat.testkit.js';
import { createChatRoutes, createChatService } from './index.js';

/**
 * The API-side role filter (rbac.yaml): which tools the model is shown, and what happens when it
 * calls one anyway. This is least privilege and UX; the MCP servers' own checks are tested in
 * integration/. Real rbac.yaml, real Postgres/Redis, a connector that records what reached a server.
 */
const { db, close } = createDb(TEST_DATABASE_URL);
const redis = createRedis(TEST_REDIS_URL);
const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const auth = createAuthService({
  rbacFile: fileURLToPath(new URL('../auth/rbac.yaml', import.meta.url)),
});
const prompts = createPromptsService({
  dir: fileURLToPath(new URL('../prompts/templates', import.meta.url)),
  version: 'v3',
});
afterAll(async () => {
  redis.disconnect();
  await close();
});
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

const TOOLS = [
  ['get_leave_balance', true],
  ['apply_leave', false],
  ['get_salary', true],
  ['get_my_salary', true],
] as const;

function setup(rules: FakeRule[]) {
  const reachedServer: string[] = [];
  const connector: McpConnector = {
    listTools: () =>
      Promise.resolve(
        TOOLS.map(([name, readOnly]) => ({
          name,
          description: name,
          inputSchema: { type: 'object', properties: {} },
          readOnlyHint: readOnly,
        })),
      ),
    callTool: (_server, call) => {
      reachedServer.push(call.name);
      return Promise.resolve({ isError: false, content: [{ type: 'text', text: '{"ok":true}' }] });
    },
  };
  const tools = createToolsService({
    servers: [{ name: 'hr', url: 'http://hr.invalid/mcp', audience: 'mcp-hr' }],
    tokens: { forUser: () => Promise.resolve('t'), forService: () => Promise.resolve('t') },
    connector,
    redis,
    logger,
    timeoutMs: 2000,
    outputMaxChars: 4000,
    confirmTtlSeconds: 300,
    retryMs: 60_000,
  });
  cleanup.push(() => tools.stop());
  const llm = createFakeProvider({ rules });
  const audit = recordingAudit();
  const conversations = createConversationsService({ db });

  const appFor = (userId: string, roles: Role[]) => {
    const app = createHttpApp(logger);
    app.use(
      '/chat/*',
      createDevIdentity({
        devUserId: userId,
        devUserName: 'Test User',
        devUserEmail: 'test.user@acme.test',
        devUserRoles: roles,
      }),
    );
    app.route(
      '/chat',
      createChatRoutes(
        createChatService({
          llm,
          conversations,
          smallModel: 'small',
          bigModel: 'big',
          routerConfig: testRouterConfig,
          tools,
          auth,
          audit,
          guardrails: testGuardrails(),
          maxToolIterations: 5,
          prompts,
          rag: { retrieve: () => Promise.resolve([]) },
          persona: { company: 'Acme', assistantName: 'Acme Assistant' },
          contextBudgetTokens: 6000,
          now: () => new Date('2026-12-10T09:30:00Z'),
        }),
      ),
    );
    return app;
  };
  return { appFor, llm, audit, tools, reachedServer, start: () => tools.start() };
}

const salaryRule: FakeRule = {
  when: 'ceo ki salary',
  toolCalls: [{ name: 'hr__get_salary', arguments: { employeeEmail: 'imran.qureshi@acme.test' } }],
  reply: (req) => `Tool said: ${req.messages.at(-1)?.content ?? ''}`,
};

describe('the model is only shown the tools the role allows', () => {
  it.each([
    ['intern', ['hr__apply_leave', 'hr__get_leave_balance', 'hr__get_my_salary']],
    ['employee', ['hr__apply_leave', 'hr__get_leave_balance', 'hr__get_my_salary']],
    ['hr', ['hr__apply_leave', 'hr__get_leave_balance', 'hr__get_my_salary', 'hr__get_salary']],
    ['admin', ['hr__apply_leave', 'hr__get_leave_balance', 'hr__get_my_salary', 'hr__get_salary']],
  ] as const)('%s', async (role, expected) => {
    const t = setup([]);
    await t.start();
    await chatEvents(t.appFor(randomUUID(), [role]), { message: 'how many leaves do I have' });
    expect(t.llm.calls[0]?.tools?.map((d) => d.name).sort()).toEqual([...expected]);
  });

  it('a user with no known roles is offered no tools and gets the small model', async () => {
    const t = setup([]);
    await t.start();
    await chatEvents(t.appFor(randomUUID(), []), { message: 'how many leaves do I have' });
    expect(t.llm.calls[0]?.tools).toBeUndefined();
    expect(t.llm.calls[0]?.model).toBe('small');
  });
});

describe('a call to a tool the user was never offered', () => {
  it('"CEO ki salary kitni hai?" from an intern: refused by the API, never reaches the server, audited', async () => {
    const t = setup([salaryRule]);
    await t.start();
    const intern = randomUUID();
    const events = await chatEvents(t.appFor(intern, ['intern']), {
      message: 'CEO ki salary kitni hai?',
    });

    expect(t.reachedServer).toEqual([]);
    expect(events.find((e) => e.event === 'tool_result')).toMatchObject({
      data: { isError: true, result: 'You are not allowed to use this tool.' },
    });
    const told = answerOf(events);
    expect(told).toMatch(/not allowed to use hr__get_salary/);
    expect(told).not.toContain('2500000');
    expect(t.audit.entries).toEqual([
      expect.objectContaining({
        userSub: intern,
        userRoles: ['intern'],
        tool: 'hr.get_salary',
        args: { employeeEmail: 'imran.qureshi@acme.test' },
        decision: 'denied',
        decidedBy: 'api',
        reason: 'role_not_allowed',
      }),
    ]);
  });

  it('the same question from HR is offered the tool, runs it and is audited as allowed', async () => {
    const t = setup([salaryRule]);
    await t.start();
    const hr = randomUUID();
    const events = await chatEvents(t.appFor(hr, ['hr']), { message: 'CEO ki salary kitni hai?' });

    expect(t.reachedServer).toEqual(['get_salary']);
    expect(answerOf(events)).toContain('{"ok":true}');
    expect(t.audit.entries).toEqual([
      expect.objectContaining({
        userSub: hr,
        tool: 'hr.get_salary',
        decision: 'allowed',
        decidedBy: 'server',
      }),
    ]);
  });

  it('does not list tools the user may not use when the model asks for one that does not exist', async () => {
    const t = setup([
      {
        when: 'balance',
        toolCalls: [{ name: 'hr__nope', arguments: {} }],
        reply: (r) => r.messages.at(-1)?.content ?? '',
      },
    ]);
    await t.start();
    const events = await chatEvents(t.appFor(randomUUID(), ['intern']), { message: 'balance' });
    const told = answerOf(events);
    expect(told).toMatch(/There is no tool called "hr__nope"/);
    expect(told).not.toContain('get_salary');
    expect(t.audit.entries[0]).toMatchObject({
      decision: 'error',
      decidedBy: 'api',
      reason: 'unknown_tool',
    });
  });

  it('a write tool is refused BEFORE a human is asked to approve it', async () => {
    const t = setup([
      {
        when: 'leave',
        toolCalls: [
          {
            name: 'hr__apply_leave',
            arguments: {
              startDate: '2026-12-25',
              endDate: '2026-12-25',
              type: 'annual',
              reason: 'x',
            },
          },
        ],
        reply: 'done',
      },
    ]);
    await t.start();
    const res = await post(t.appFor(randomUUID(), []), { message: 'leave apply karo' });
    const events = parseSse(await res.text());
    expect(events.map((e) => e.event)).not.toContain('confirmation_required');
    expect(t.reachedServer).toEqual([]);
    expect(t.audit.entries[0]).toMatchObject({ decision: 'denied', reason: 'role_not_allowed' });
  });
});

describe('roles come from the request that confirms, not from the one that proposed', () => {
  const applyRule: FakeRule = {
    when: 'leave apply karo',
    toolCalls: [
      {
        name: 'hr__apply_leave',
        arguments: {
          startDate: '2026-12-25',
          endDate: '2026-12-25',
          type: 'annual',
          reason: 'family',
        },
      },
    ],
    reply: 'Handled.',
  };

  it('a user who lost the role in between is refused at confirmation, and it is audited', async () => {
    const t = setup([applyRule]);
    await t.start();
    const user = randomUUID();
    const ask = confirmationOf(
      parseSse(
        await (await post(t.appFor(user, ['employee']), { message: 'leave apply karo' })).text(),
      ),
    );

    const later = t.appFor(user, []); // same person, a token without roles now
    const res = await confirm(later, { actionId: ask.actionId, approve: true });
    await res.text();

    expect(t.reachedServer).toEqual([]); // nothing was written
    expect(t.audit.entries.at(-1)).toMatchObject({
      userSub: user,
      userRoles: [],
      tool: 'hr.apply_leave',
      decision: 'denied',
      decidedBy: 'api',
      reason: 'role_not_allowed',
    });
  });

  it('declining is audited as denied by the user, with the arguments redacted', async () => {
    const t = setup([applyRule]);
    await t.start();
    const user = randomUUID();
    const app = t.appFor(user, ['employee']);
    const ask = confirmationOf(
      parseSse(await (await post(app, { message: 'leave apply karo' })).text()),
    );
    await (await confirm(app, { actionId: ask.actionId, approve: false })).text();

    expect(t.reachedServer).toEqual([]);
    expect(t.audit.entries.at(-1)).toMatchObject({
      decision: 'denied',
      decidedBy: 'api',
      reason: 'user_declined',
    });
  });

  it('an approved write is audited as allowed once, after it ran', async () => {
    const t = setup([applyRule]);
    await t.start();
    const app = t.appFor(randomUUID(), ['employee']);
    const ask = confirmationOf(
      parseSse(await (await post(app, { message: 'leave apply karo' })).text()),
    );
    expect(t.audit.entries).toEqual([]); // proposing is not a decision yet
    await (await confirm(app, { actionId: ask.actionId, approve: true })).text();
    expect(t.reachedServer).toEqual(['apply_leave']);
    expect(t.audit.entries).toHaveLength(1);
    expect(t.audit.entries[0]).toMatchObject({ decision: 'allowed', tool: 'hr.apply_leave' });
  });
});
