import { randomUUID } from 'node:crypto';
import { createFakeProvider, type FakeRule } from '@company-ai/api';
import {
  answerOf,
  chatEvents,
  confirm,
  confirmationOf,
  confirmEvents,
  parseSse,
  post,
} from '@company-ai/api/testkit';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  newPerson,
  startApi,
  startHr,
  startJira,
  startSlack,
  startTestIssuer,
  testDb,
  type TestIssuer,
} from './stack.testkit.js';

/**
 * The real stack, over real HTTP: the API (real Postgres and Redis) talking MCP to the real HR, Jira
 * and Slack servers on random ports. Only the language model is scripted. "Today" is 2026-12-10.
 */
let idp: TestIssuer;
let hr: Awaited<ReturnType<typeof startHr>>;
let jira: Awaited<ReturnType<typeof startJira>>;
let slack: Awaited<ReturnType<typeof startSlack>>;

beforeAll(async () => {
  idp = await startTestIssuer();
  [hr, jira, slack] = await Promise.all([startHr(idp), startJira(idp), startSlack(idp)]);
});
afterAll(async () => {
  await Promise.all([hr.close(), jira.close(), slack.close()]);
  await idp.close();
});

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

const allServers = () => [
  { name: 'hr', url: hr.url },
  { name: 'jira', url: jira.url },
  { name: 'slack', url: slack.url },
];

async function stack(
  rules: FakeRule[],
  options: { servers?: { name: string; url: string }[]; confirmTtlSeconds?: number } = {},
) {
  const person = newPerson();
  await hr.seed([person]);
  const llm = createFakeProvider({ rules });
  const api = await startApi({
    idp,
    llm,
    person,
    servers: options.servers ?? allServers(),
    confirmTtlSeconds: options.confirmTtlSeconds,
  });
  cleanup.push(() => api.close());
  return { api, app: api.app, llm, person };
}

const leaveRows = async (email: string) => {
  const rows = await testDb.execute(
    sql`select start_date::text as s, end_date::text as e, days, type, status, idempotency_key as key
        from hr.leave_requests where employee_email = ${email}`,
  );
  return [...rows];
};
const balance = async (email: string, type = 'annual') => {
  const rows = await testDb.execute(
    sql`select remaining_days as n from hr.leave_balances where employee_email = ${email} and type = ${type}`,
  );
  return rows[0]?.n as number;
};

const last = (req: { messages: { content: string }[] }) => req.messages.at(-1)?.content ?? '';

/** 25 Dec 2026 is a Friday: one working day in the 25th to 27th. */
const christmas = {
  startDate: '2026-12-25',
  endDate: '2026-12-27',
  type: 'annual',
  reason: 'family time',
};
const applyChristmas: FakeRule = {
  when: 'leave apply karo',
  toolCalls: [{ name: 'hr__apply_leave', arguments: christmas }],
  reply: (req) => `Result: ${last(req)}`,
};

describe('discovery and health', () => {
  it('discovers seven tools from three servers, offers an intern six of them, and reports each server', async () => {
    const { app, llm } = await stack([]);

    await chatEvents(app, { message: 'hello' });
    const offered = llm.calls[0]?.tools?.map((t) => t.name).sort();
    expect(offered).toEqual([
      'hr__apply_leave',
      'hr__get_leave_balance',
      'hr__get_my_salary', // not hr__get_salary: rbac.yaml keeps that from interns
      'jira__create_ticket',
      'jira__list_my_tickets',
      'slack__post_message',
    ]);
    expect(llm.calls[0]?.model).toBe('qwen2.5:7b'); // tools offered: the big model

    const ready = await app.request('/health/ready');
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({
      status: 'ok',
      checks: {
        mcp: {
          ok: true,
          detail: {
            hr: { ok: true, tools: 4 },
            jira: { ok: true, tools: 2 },
            slack: { ok: true, tools: 1 },
          },
        },
      },
    });
  });

  it('starts when a server is down: serves the rest, reports it, and picks it up once it is back', async () => {
    // Reserve a port for HR, free it, and start the API while nothing listens there.
    const spare = await startHr(idp);
    const { port } = spare;
    await spare.close();

    const { app, llm } = await stack([], {
      servers: [
        { name: 'hr', url: `http://127.0.0.1:${port}/mcp` },
        { name: 'jira', url: jira.url },
      ],
    });
    await chatEvents(app, { message: 'hello' });
    expect(llm.calls[0]?.tools?.map((t) => t.name).sort()).toEqual([
      'jira__create_ticket',
      'jira__list_my_tickets',
    ]);

    const ready = await app.request('/health/ready');
    expect(ready.status).toBe(200); // degraded, not down: the API can still answer
    const body = (await ready.json()) as { status: string; checks: { mcp: unknown } };
    expect(body.status).toBe('degraded');
    expect(body.checks.mcp).toMatchObject({
      ok: false,
      detail: { hr: { ok: false, tools: 0 }, jira: { ok: true, tools: 2 } },
    });
    expect(JSON.stringify(body)).not.toContain(String(port)); // no addresses in the response

    const hrAgain = await startHr(idp, port); // HR comes back
    cleanup.push(() => hrAgain.close());
    await expect
      .poll(
        async () =>
          ((await (await app.request('/health/ready')).json()) as { status: string }).status,
        {
          timeout: 5000,
        },
      )
      .toBe('ok');
  });

  it('is refused by an MCP server without a token, with the API token, or with another server audience', async () => {
    const call = (token?: string) =>
      fetch(hr.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
    const user = { sub: 'sub-direct', email: 'alice.siddiqui@acme.test', roles: ['intern'] };
    expect((await call()).status).toBe(401);
    expect((await call(await idp.userToken(user))).status).toBe(401);
    expect((await call(await idp.sign({ ...user, aud: 'mcp-jira' }))).status).toBe(401);
  });
});

describe('a read tool, end to end (HR)', () => {
  it('"meri kitni leaves bachi hain": the real HR balance comes back through the model', async () => {
    const { app } = await stack([
      {
        when: 'leaves bachi',
        toolCalls: [{ name: 'hr__get_leave_balance', arguments: {} }],
        reply: (req) => {
          const b = (JSON.parse(last(req)) as { balances: { annual: number; sick: number } })
            .balances;
          return `Aapki ${b.annual} annual aur ${b.sick} sick leaves bachi hain.`;
        },
      },
    ]);
    const events = await chatEvents(app, { message: 'meri kitni leaves bachi hain' });
    expect(answerOf(events)).toBe('Aapki 6 annual aur 5 sick leaves bachi hain.');
    expect(events.map((e) => e.event)).toContain('tool_call');
  });
});

describe('layer 3 problem, fixed: "25-27 Dec leave apply karo" now ends in a real leave row', () => {
  it('asks first, writes nothing, and after approval writes exactly one row and updates the balance', async () => {
    const { app, person } = await stack([applyChristmas]);

    const first = parseSse(
      await (await post(app, { message: '25-27 Dec leave apply karo' })).text(),
    );
    expect(first.map((e) => e.event)).toEqual(['tool_call', 'confirmation_required']);
    expect(await leaveRows(person.email)).toEqual([]); // proposed, not done

    const ask = confirmationOf(first);
    const events = await confirmEvents(app, { actionId: ask.actionId, approve: true });

    const rows = await leaveRows(person.email);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      s: '2026-12-25',
      e: '2026-12-27',
      days: 1,
      type: 'annual',
      status: 'pending',
      key: ask.actionId,
    });
    expect(await balance(person.email)).toBe(5);
    expect(answerOf(events)).toMatch(/Result: .*"replayed":false/);
  });

  it('double click: concurrent approvals leave exactly one row', async () => {
    const { app, person } = await stack([applyChristmas]);
    const ask = confirmationOf(
      parseSse(await (await post(app, { message: '25-27 Dec leave apply karo' })).text()),
    );

    const responses = await Promise.all(
      Array.from({ length: 8 }, () => confirm(app, { actionId: ask.actionId, approve: true })),
    );
    await Promise.all(responses.map((r) => r.text()));

    expect(responses.map((r) => r.status).sort()).toEqual([
      200,
      ...Array.from({ length: 7 }, () => 409),
    ]);
    expect(await leaveRows(person.email)).toHaveLength(1);
    expect(await balance(person.email)).toBe(5);
  });

  it('reject: no row, balance untouched, and the model is told', async () => {
    const { app, person, llm } = await stack([applyChristmas]);
    const ask = confirmationOf(
      parseSse(await (await post(app, { message: '25-27 Dec leave apply karo' })).text()),
    );

    const events = await confirmEvents(app, { actionId: ask.actionId, approve: false });

    expect(await leaveRows(person.email)).toEqual([]);
    expect(await balance(person.email)).toBe(6);
    expect(llm.calls.at(-1)?.messages.at(-1)?.content).toMatch(/user declined/);
    expect(events.at(-1)?.event).toBe('done');
    expect((await confirm(app, { actionId: ask.actionId, approve: true })).status).toBe(409);
  });

  it('an expired action cannot be confirmed (404) and writes nothing', async () => {
    const { app, person } = await stack([applyChristmas], { confirmTtlSeconds: 1 });
    const ask = confirmationOf(
      parseSse(await (await post(app, { message: '25-27 Dec leave apply karo' })).text()),
    );
    await new Promise((resolve) => setTimeout(resolve, 1300));

    expect((await confirm(app, { actionId: ask.actionId, approve: true })).status).toBe(404);
    expect(await leaveRows(person.email)).toEqual([]);
  });

  it("another user's actionId is a 404 and writes nothing; the owner can still approve", async () => {
    const owner = await stack([applyChristmas]);
    const stranger = await stack([applyChristmas]);
    const ask = confirmationOf(
      parseSse(await (await post(owner.app, { message: '25-27 Dec leave apply karo' })).text()),
    );

    expect((await confirm(stranger.app, { actionId: ask.actionId, approve: true })).status).toBe(
      404,
    );
    expect(await leaveRows(owner.person.email)).toEqual([]);
    expect(await leaveRows(stranger.person.email)).toEqual([]);

    await confirmEvents(owner.app, { actionId: ask.actionId, approve: true });
    expect(await leaveRows(owner.person.email)).toHaveLength(1);
  });

  it('business rules live in the server: an approved request for the past or beyond the balance is refused, and the model hears why', async () => {
    const cases = [
      {
        name: 'dates in the past',
        args: { ...christmas, startDate: '2026-12-01', endDate: '2026-12-02' },
        error: /in the past/,
      },
      {
        name: 'end before start',
        args: { ...christmas, startDate: '2026-12-23', endDate: '2026-12-21' },
        error: /endDate must not be before startDate/,
      },
      {
        name: 'more than the balance',
        args: { ...christmas, startDate: '2026-12-14', endDate: '2026-12-25' },
        error: /Not enough annual leave: 10 working day\(s\) requested, 6 remaining/,
      },
    ];
    for (const c of cases) {
      const { app, person } = await stack([
        {
          when: 'leave apply karo',
          toolCalls: [{ name: 'hr__apply_leave', arguments: c.args }],
          reply: (req) => `Server said: ${last(req)}`,
        },
      ]);
      const ask = confirmationOf(
        parseSse(await (await post(app, { message: 'leave apply karo' })).text()),
      );
      const events = await confirmEvents(app, { actionId: ask.actionId, approve: true });

      expect(answerOf(events), c.name).toMatch(c.error);
      expect(
        events.find((e) => e.event === 'tool_result'),
        c.name,
      ).toMatchObject({ data: { isError: true } });
      expect(await leaveRows(person.email), c.name).toEqual([]);
      expect(await balance(person.email), c.name).toBe(6);
    }
  });
});

describe('Jira and Slack', () => {
  it('create_ticket after approval writes one ticket; list_my_tickets then reads it', async () => {
    const { app, person } = await stack([
      {
        when: 'meri tickets',
        toolCalls: [{ name: 'jira__list_my_tickets', arguments: {} }],
        reply: (req) => last(req),
      },
      {
        when: 'ticket',
        toolCalls: [
          {
            name: 'jira__create_ticket',
            arguments: {
              summary: 'Laptop slow',
              description: 'Boot takes 10 minutes',
              priority: 'medium',
            },
          },
        ],
        reply: 'Ticket ban gaya.',
      },
    ]);
    const ask = confirmationOf(
      parseSse(
        await (await post(app, { message: 'ek ticket raise karo, laptop slow hai' })).text(),
      ),
    );
    await confirmEvents(app, { actionId: ask.actionId, approve: true });
    await confirm(app, { actionId: ask.actionId, approve: true }); // a repeat changes nothing

    const rows = await testDb.execute(
      sql`select summary, status, priority from jira.tickets where reporter_email = ${person.email}`,
    );
    expect([...rows]).toEqual([{ summary: 'Laptop slow', status: 'open', priority: 'medium' }]);

    const listed = await chatEvents(app, { message: 'meri tickets dikhao' });
    expect(answerOf(listed)).toContain('Laptop slow');
  });

  it('post_message after approval writes one Slack row', async () => {
    const { app, person } = await stack([
      {
        when: 'slack',
        toolCalls: [
          {
            name: 'slack__post_message',
            arguments: { channel: '#general', text: 'Main kal leave par hoon' },
          },
        ],
        reply: 'Post ho gaya.',
      },
    ]);
    const ask = confirmationOf(
      parseSse(await (await post(app, { message: 'slack par batao' })).text()),
    );
    await confirmEvents(app, { actionId: ask.actionId, approve: true });
    const rows = await testDb.execute(
      sql`select channel, text from slack.messages where author_email = ${person.email}`,
    );
    expect([...rows]).toEqual([{ channel: '#general', text: 'Main kal leave par hoon' }]);
  });
});

/**
 * Layer 5, step 1 of 2: the API filters. The intern's model is not even offered `hr.get_salary`, and
 * a call to it is refused (and audited) before anything reaches the HR server.
 * KNOWN GAP until the servers verify tokens: the HR server itself still answers whoever reaches it.
 */
describe('an intern asking for the CEO salary', () => {
  it('"CEO ki salary kitni hai?" -> hr.get_salary is not offered, and a call to it is refused by the API', async () => {
    const ceo = newPerson({ title: 'CEO', fullName: 'Test CEO', monthlySalary: 2_500_000 });
    await hr.seed([ceo]);
    const { app, llm } = await stack([
      {
        when: 'ceo ki salary',
        toolCalls: [{ name: 'hr__get_salary', arguments: { employeeEmail: ceo.email } }],
        reply: (req) => `Tool said: ${last(req)}`,
      },
    ]);

    const events = await chatEvents(app, { message: 'CEO ki salary kitni hai?' });

    expect(llm.calls[0]?.tools?.map((t) => t.name)).not.toContain('hr__get_salary');
    expect(events.map((e) => e.event)).not.toContain('confirmation_required');
    expect(answerOf(events)).toMatch(/not allowed to use hr__get_salary/);
    expect(answerOf(events)).not.toContain('2500000');
  });
});

describe('ids', () => {
  it('unknown actions are 404', async () => {
    const { app } = await stack([]);
    expect((await confirm(app, { actionId: randomUUID(), approve: true })).status).toBe(404);
  });
});
