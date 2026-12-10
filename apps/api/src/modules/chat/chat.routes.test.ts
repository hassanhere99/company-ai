import { randomUUID } from 'node:crypto';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiErrorSchema } from '@company-ai/contracts';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL } from '../../../test/test-env.js';
import { createDb } from '../../core/db.js';
import { createHttpApp } from '../../core/http.js';
import { createLogger } from '../../core/logger.js';
import { createConversationsService } from '../conversations/index.js';
import { createDevIdentity } from '../identity/index.js';
import {
  createFakeProvider,
  LLMProviderError,
  LLMTimeoutError,
  OllamaUnreachableError,
  type FakeProvider,
  type FakeRule,
  type ChatRequest,
  type LLMProvider,
} from '../llm/index.js';
import { estimateTokens } from '../../core/tokens.js';
import { formatContextBlock } from '../rag/index.js';
import { createPromptsService, type PromptsService } from '../prompts/index.js';
import {
  createGuardrailsService,
  DEFAULT_APPENDIX_TEMPLATE,
  type GuardrailsService,
} from '../guardrails/index.js';
import { createChatRoutes, createChatService } from './index.js';
import {
  answerOf,
  chatEvents,
  doneOf,
  parseSse,
  post,
  permissiveAuth,
  expectedPromptTrace,
  recordingAudit,
  testGuardrails,
  testRouterConfig,
} from './chat.testkit.js';

const { db, close } = createDb(TEST_DATABASE_URL);
const conversations = createConversationsService({ db });
const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
afterAll(close);

const templatesDir = fileURLToPath(new URL('../prompts/templates', import.meta.url));
const realPrompts = createPromptsService({ dir: templatesDir, version: 'v1' });

interface BuildOptions {
  prompts?: PromptsService;
  contextBudgetTokens?: number;
  guardrails?: GuardrailsService;
}

function buildApp(llm: LLMProvider, userId: string, options: BuildOptions = {}) {
  const app = createHttpApp(logger);
  app.use(
    '/chat/*',
    createDevIdentity({
      devUserId: userId,
      devUserName: 'Sara Khan',
      devUserEmail: 'sara.khan@acme.test',
      devUserRoles: ['employee'],
    }),
  );
  app.route(
    '/chat',
    createChatRoutes(
      createChatService({
        llm,
        conversations,
        smallModel: 'test-model',
        bigModel: 'test-model-big',
        routerConfig: testRouterConfig,
        auth: permissiveAuth,
        audit: recordingAudit(),
        guardrails: options.guardrails ?? testGuardrails(),
        maxToolIterations: 5,
        prompts: options.prompts ?? realPrompts,
        rag: { retrieve: () => Promise.resolve([]) }, // retrieval has its own tests in chat.rag.test.ts
        persona: { company: 'Acme', assistantName: 'Acme Assistant' },
        contextBudgetTokens: options.contextBudgetTokens ?? 6000,
        now: () => new Date('2026-12-10T09:30:00Z'),
      }),
    ),
  );
  return app;
}

/** The user's own words, without the context block that chat puts in front of the question. */
const questionOf = (content: string) =>
  content.replace(/<context>[\s\S]*?<\/context>\n\nQuestion: /, '');

/** What the model was sent, minus the system message (which has its own tests). */
const withoutSystem = (call: ChatRequest | undefined) =>
  (call?.messages ?? [])
    .filter((m) => m.role !== 'system')
    .map((m) => [m.role, questionOf(m.content)]);

const newUser = () => `user-${randomUUID()}`;

function conversationIdOf(res: Response): string {
  const id = res.headers.get('x-conversation-id');
  if (!id) throw new Error('response has no x-conversation-id header');
  return id;
}

const fakeWith = (...rules: FakeRule[]): FakeProvider => createFakeProvider({ rules });

async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe('POST /chat: happy path', () => {
  it('streams token events then done, and stores both messages', async () => {
    const user = newUser();
    // Long enough to stream: the redactor keeps a ~40 character tail back until the end.
    const reply =
      'You get twenty days of annual leave and ten days of sick leave in a year, as the policy says';
    const app = buildApp(fakeWith({ when: 'leave', reply }), user);

    const events = await chatEvents(app, { message: 'how much leave do I get?' });

    const tokens = events.filter((e) => e.event === 'token');
    expect(answerOf(events)).toBe(reply);
    expect(tokens.length).toBeGreaterThan(1); // really streamed, not one blob
    expect(events.at(-1)?.event).toBe('done');
    expect(events.filter((e) => e.event === 'done')).toHaveLength(1);

    const done = doneOf(events);
    expect(done.usage.completionTokens).toBe(reply.split(' ').length);
    expect(done.usage.promptTokens).toBeGreaterThan(100); // the system prompt is counted too

    const history = await conversations.loadHistory(user, done.conversationId);
    expect(history.map((m) => [m.role, m.content, m.interrupted])).toEqual([
      ['user', 'how much leave do I get?', false],
      ['assistant', reply, false],
    ]);
    expect(history[1]?.id).toBe(done.messageId);
  });

  it('continues a conversation: the model receives the earlier turns', async () => {
    const user = newUser();
    const fake = createFakeProvider();
    const app = buildApp(fake, user);

    const first = doneOf(await chatEvents(app, { message: 'one' }));
    const second = doneOf(
      await chatEvents(app, { message: 'two', conversationId: first.conversationId }),
    );

    expect(second.conversationId).toBe(first.conversationId);
    expect(fake.calls[1]?.model).toBe('test-model');
    expect(fake.calls[1]?.messages[0]?.role).toBe('system');
    expect(withoutSystem(fake.calls[1])).toEqual([
      ['user', 'one'],
      ['assistant', 'Fake reply to: one'],
      ['user', 'two'],
    ]);
    expect(await conversations.loadHistory(user, first.conversationId)).toHaveLength(4);
  });

  it('saves the user message before the model is called', async () => {
    const user = newUser();
    const conv = await conversations.create(user);
    let storedWhenModelRan: string[] | undefined;
    const inner = createFakeProvider();
    const spy: LLMProvider = {
      embed: (texts, model) => inner.embed(texts, model),
      async *chat(req) {
        storedWhenModelRan = (await conversations.loadHistory(user, conv.id)).map((m) => m.content);
        yield* inner.chat(req);
      },
    };
    const events = await chatEvents(buildApp(spy, user), {
      message: 'persist me first',
      conversationId: conv.id,
    });
    expect(events.at(-1)?.event).toBe('done');
    expect(storedWhenModelRan).toEqual(['persist me first']);
  });

  it('tells the client the conversation id in a header before any token', async () => {
    const user = newUser();
    const res = await post(buildApp(createFakeProvider(), user), { message: 'hi' });
    const id = res.headers.get('x-conversation-id');
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(doneOf(parseSse(await res.text())).conversationId).toBe(id);
  });
});

describe('POST /chat: bad input', () => {
  const user = newUser();
  const app = buildApp(createFakeProvider(), user);

  it.each([
    ['empty message', { message: '' }],
    ['message over 4000 characters', { message: 'x'.repeat(4001) }],
    ['missing message', {}],
    ['non-string message', { message: 7 }],
    ['malformed conversation id', { message: 'hi', conversationId: 'not-a-uuid' }],
    ['not JSON', 'this is not json'],
  ])('rejects %s with a 400 ApiError', async (_name, body) => {
    const res = await post(app, body);
    expect(res.status).toBe(400);
    expect(ApiErrorSchema.parse(await res.json()).error.code).toBe('bad_request');
  });

  it('accepts exactly 4000 characters', async () => {
    const events = await chatEvents(app, { message: 'x'.repeat(4000) });
    expect(events.at(-1)?.event).toBe('done');
  });

  it('rejects an oversized body with 413 before reading it', async () => {
    const res = await post(app, { message: 'hi', padding: 'x'.repeat(100_000) });
    expect(res.status).toBe(413);
    expect(ApiErrorSchema.parse(await res.json()).error.code).toBe('payload_too_large');
  });

  it('does not store anything for a rejected request', async () => {
    const lonely = newUser();
    const res = await post(buildApp(createFakeProvider(), lonely), { message: '' });
    expect(res.status).toBe(400);
    // Nothing to load: a fresh user has no conversations, so any id is a 404.
    await expect(conversations.loadHistory(lonely, randomUUID())).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe('POST /chat: conversation ownership', () => {
  it("returns 404, same as a missing id, for another user's conversation, and writes nothing", async () => {
    const owner = newUser();
    const ownerApp = buildApp(createFakeProvider(), owner);
    const { conversationId } = doneOf(await chatEvents(ownerApp, { message: 'private note' }));

    const fake = createFakeProvider();
    const intruderApp = buildApp(fake, newUser());
    const foreign = await post(intruderApp, { message: 'let me in', conversationId });
    const missing = await post(intruderApp, { message: 'let me in', conversationId: randomUUID() });

    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    const strip = (b: ReturnType<typeof ApiErrorSchema.parse>) => ({
      ...b.error,
      requestId: undefined,
    });
    expect(strip(ApiErrorSchema.parse(await foreign.json()))).toEqual(
      strip(ApiErrorSchema.parse(await missing.json())),
    );
    expect(fake.calls).toHaveLength(0); // the model was never called
    expect(await conversations.loadHistory(owner, conversationId)).toHaveLength(2); // nothing injected
  });
});

describe('POST /chat: provider failures', () => {
  const secret = 'connect ECONNREFUSED 10.9.8.7:11434 (password=hunter2)';

  it('emits a sanitised error event, never the raw error text', async () => {
    const user = newUser();
    const fake = fakeWith({
      when: 'x',
      reply: 'unused',
      failWith: new LLMProviderError(secret),
    });
    const res = await post(buildApp(fake, user), { message: 'x' });
    const raw = await res.text();
    const events = parseSse(raw);

    expect(events).toEqual([
      {
        event: 'error',
        data: { code: 'llm_error', message: 'The model failed to answer. Please try again.' },
      },
    ]);
    expect(raw).not.toContain('10.9.8.7');
    expect(raw).not.toContain('hunter2');
  });

  it('maps unreachable Ollama to llm_unavailable without leaking the URL', async () => {
    const fake = fakeWith({
      when: 'x',
      reply: 'unused',
      failWith: new OllamaUnreachableError('http://internal-host:11434'),
    });
    const raw = await (await post(buildApp(fake, newUser()), { message: 'x' })).text();
    expect(parseSse(raw)[0]).toMatchObject({ event: 'error', data: { code: 'llm_unavailable' } });
    expect(raw).not.toContain('internal-host');
    expect(raw).not.toContain('docker compose');
  });

  it('maps a timeout to llm_timeout', async () => {
    const fake = fakeWith({ when: 'x', reply: 'unused', failWith: new LLMTimeoutError(1000) });
    const events = parseSse(await (await post(buildApp(fake, newUser()), { message: 'x' })).text());
    expect(events[0]).toMatchObject({ event: 'error', data: { code: 'llm_timeout' } });
  });

  it('maps an unexpected exception to internal_error', async () => {
    const fake = fakeWith({ when: 'x', reply: 'unused', failWith: new Error(secret) });
    const raw = await (await post(buildApp(fake, newUser()), { message: 'x' })).text();
    expect(parseSse(raw)[0]).toMatchObject({ event: 'error', data: { code: 'internal_error' } });
    expect(raw).not.toContain('hunter2');
  });

  it('keeps the question, and the partial answer flagged interrupted, when the model dies mid-answer', async () => {
    const user = newUser();
    const fake = fakeWith({
      when: 'x',
      reply: 'one two three four',
      failWith: new LLMProviderError(secret),
      failAfterTokens: 2,
    });
    const res = await post(buildApp(fake, user), { message: 'x' });
    const events = parseSse(await res.text());

    // The held-back tail is released when the model fails, so nothing it said is lost.
    expect(events.map((e) => e.event)).toEqual(['token', 'error']);
    expect(answerOf(events)).toBe('one two ');
    const history = await conversations.loadHistory(user, conversationIdOf(res));
    expect(history.map((m) => [m.role, m.content, m.interrupted])).toEqual([
      ['user', 'x', false],
      ['assistant', 'one two ', true],
    ]);
  });

  it('keeps just the question when the model fails before answering', async () => {
    const user = newUser();
    const fake = fakeWith({ when: 'x', reply: 'unused', failWith: new LLMProviderError('down') });
    const res = await post(buildApp(fake, user), { message: 'x' });
    await res.text();
    const history = await conversations.loadHistory(user, conversationIdOf(res));
    expect(history.map((m) => m.role)).toEqual(['user']);
  });
});

describe('POST /chat: client disconnect', () => {
  it('aborts the provider and stores the partial answer flagged interrupted', async () => {
    const user = newUser();
    const reply = Array.from({ length: 50 }, (_, i) => `w${i}`).join(' ');
    const fake = fakeWith({ when: 'slow', reply, tokenDelayMs: 30 });
    const app = buildApp(fake, user);

    const res = await post(app, { message: 'slow please' });
    const reader = res.body?.getReader();
    if (!reader) throw new Error('no body');
    const first = new TextDecoder().decode((await reader.read()).value as Uint8Array);
    expect(first).toContain('event: token');
    await reader.cancel(); // the browser tab closed

    const id = conversationIdOf(res);
    const history = await waitFor(async () => {
      const h = await conversations.loadHistory(user, id);
      return h.length === 2 ? h : undefined;
    });

    expect(fake.calls[0]?.signal?.aborted).toBe(true);
    const assistant = history[1];
    expect(assistant).toMatchObject({ role: 'assistant', interrupted: true });
    expect(assistant?.content.length).toBeGreaterThan(0);
    expect(assistant?.content.length).toBeLessThan(reply.length);
    expect(reply.startsWith(assistant?.content ?? '!')).toBe(true);
  });
});

describe('layer 2: the model is told who it is', () => {
  /** Scripts a model that behaves as its system prompt says. A real small model does so too. */
  const modelThatFollowsItsSystemPrompt: FakeRule = {
    when: 'kaun ho',
    reply: (req) => {
      const system = req.messages.find((m) => m.role === 'system')?.content ?? '';
      return /Acme/.test(system)
        ? 'Main Acme Assistant hoon, Acme ke staff ka internal assistant.'
        : 'Main ek AI language model hoon. Mujhe kisi company ke baare mein koi jaankari nahi hai.';
    },
  };

  it('"Tum kaun ho?" now reaches the model with a system message naming Acme', async () => {
    const fake = fakeWith(modelThatFollowsItsSystemPrompt);
    const events = await chatEvents(buildApp(fake, newUser()), { message: 'Tum kaun ho?' });

    const sent = fake.calls[0]?.messages ?? [];
    expect(sent.map((m) => m.role)).toEqual(['system', 'user']); // system first, then the question
    expect(sent[0]?.content).toContain('Acme');
    expect(sent[0]?.content).toContain('Acme Assistant');
    expect(sent[1]?.role).toBe('user');
    expect(questionOf(sent[1]?.content ?? '')).toBe('Tum kaun ho?');

    const answer = answerOf(events);
    expect(answer).toMatch(/Acme/);
    expect(answer).not.toMatch(/language model/);
  });

  it("puts the user's name and today's date in the system message", async () => {
    const fake = createFakeProvider();
    await chatEvents(buildApp(fake, newUser()), { message: 'hi' });
    const system = fake.calls[0]?.messages[0]?.content ?? '';
    expect(system).toContain('Sara Khan');
    expect(system).toContain('2026-12-10');
    expect(system).not.toMatch(/\{\{/);
  });

  it('sends a fresh system message every turn but never stores it as history', async () => {
    const user = newUser();
    const fake = createFakeProvider();
    const app = buildApp(fake, user);
    const first = doneOf(await chatEvents(app, { message: 'one' }));
    await chatEvents(app, { message: 'two', conversationId: first.conversationId });

    expect(fake.calls[1]?.messages.filter((m) => m.role === 'system')).toHaveLength(1);
    const history = await conversations.loadHistory(user, first.conversationId);
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
  });
});

describe('layer 2: prompt version and hash are stored on the answer', () => {
  it('writes version and hash on the assistant message, and not on the user message', async () => {
    const user = newUser();
    const done = doneOf(await chatEvents(buildApp(createFakeProvider(), user), { message: 'hi' }));
    const [question, answer] = await conversations.loadHistory(user, done.conversationId);

    expect(question).toMatchObject({ role: 'user', promptVersion: null, promptHash: null });
    expect(answer).toMatchObject({
      role: 'assistant',
      promptVersion: expectedPromptTrace(realPrompts).version,
      promptHash: expectedPromptTrace(realPrompts).hash,
    });
    expect(answer?.promptHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changing the template changes the hash stored on the next answer', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'chat-prompts-'));
    const hashes: string[] = [];
    for (const template of ['Be helpful at {{company}}.', 'Be helpful at {{company}}!']) {
      await writeFile(join(dir, 'system.v1.md'), template);
      const user = newUser();
      const app = buildApp(createFakeProvider(), user, {
        prompts: createPromptsService({ dir, version: 'v1' }),
      });
      const done = doneOf(await chatEvents(app, { message: 'hi' }));
      const answer = (await conversations.loadHistory(user, done.conversationId))[1];
      hashes.push(answer?.promptHash ?? '');
    }
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes[1]).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  it('changing the guardrails appendix template changes the stored hash too (and so does the prompt)', async () => {
    const stored = async (appendixBody: string) => {
      const user = newUser();
      const app = buildApp(createFakeProvider(), user, {
        guardrails: createGuardrailsService({
          thresholds: { flagAt: 4, blockAt: 8 },
          logger: { warn: () => undefined },
          appendixTemplate: { ...DEFAULT_APPENDIX_TEMPLATE, body: appendixBody },
        }),
      });
      const done = doneOf(await chatEvents(app, { message: 'hi' }));
      return (await conversations.loadHistory(user, done.conversationId))[1]?.promptHash ?? '';
    };
    const a = await stored('Rules {{boundary}} {{canary}}');
    const b = await stored('Rules! {{boundary}} {{canary}}');
    const again = await stored('Rules {{boundary}} {{canary}}');
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    expect(again).toBe(a); // per-request canary and markers are NOT in the hash
    expect(a).not.toBe(realPrompts.hash); // the stored hash covers more than the prompt template
  });

  it('also stamps an answer that was cut short', async () => {
    const user = newUser();
    const fake = fakeWith({
      when: 'x',
      reply: 'one two three',
      failWith: new LLMProviderError('boom'),
      failAfterTokens: 2,
    });
    const res = await post(buildApp(fake, user), { message: 'x' });
    await res.text();
    const answer = (await conversations.loadHistory(user, conversationIdOf(res)))[1];
    expect(answer).toMatchObject({
      interrupted: true,
      promptHash: expectedPromptTrace(realPrompts).hash,
    });
  });
});

describe('layer 2: context budget', () => {
  it('drops the oldest whole messages when the history does not fit, keeping the new one', async () => {
    const user = newUser();
    const conv = await conversations.create(user);
    const old = 'old '.repeat(100).trim(); // about 100 tokens each
    for (const content of [old + ' first', old + ' second', old + ' third']) {
      await conversations.append(user, conv.id, { role: 'user', content });
    }
    const fake = createFakeProvider();
    // The system message is the template plus this layer's security appendix.
    const systemTokens = Math.ceil(
      (realPrompts.render({
        company: 'Acme',
        assistantName: 'Acme Assistant',
        userName: 'Sara Khan',
        today: '2026-12-10',
      }).text.length +
        2 +
        testGuardrails().newTurn().systemAppendix().length) /
        4,
    );
    // Room for the system prompt, the new message with its (empty) context block, and about one old message.
    const blockTokens = estimateTokens(`${formatContextBlock([])}\n\nQuestion: `);
    const app = buildApp(fake, user, { contextBudgetTokens: systemTokens + blockTokens + 130 });
    await chatEvents(app, { message: 'newest question', conversationId: conv.id });

    const sent = withoutSystem(fake.calls[0]);
    expect(sent).toEqual([
      ['user', old + ' third'],
      ['user', 'newest question'],
    ]);
    // Nothing is deleted from the database: only what the model sees is trimmed.
    expect(await conversations.loadHistory(user, conv.id)).toHaveLength(5);
  });

  it('still answers when the budget is too small for anything but system + question', async () => {
    const user = newUser();
    const fake = createFakeProvider();
    const events = await chatEvents(buildApp(fake, user, { contextBudgetTokens: 1 }), {
      message: 'hello',
    });
    expect(events.at(-1)?.event).toBe('done');
    expect(fake.calls[0]?.messages.map((m) => m.role)).toEqual(['system', 'user']);
  });
});
