import { randomUUID } from 'node:crypto';
import { ApiErrorSchema, SseEventSchema, type SseEvent } from '@company-ai/contracts';
import { afterAll, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL } from '../../../test/test-env.js';
import { createDb } from '../../core/db.js';
import { createHttpApp } from '../../core/http.js';
import { createLogger } from '../../core/logger.js';
import { createConversationsService } from '../conversations/index.js';
import { createIdentityMiddleware } from '../identity/index.js';
import {
  createFakeProvider,
  LLMProviderError,
  LLMTimeoutError,
  OllamaUnreachableError,
  type FakeProvider,
  type FakeRule,
  type LLMProvider,
} from '../llm/index.js';
import { createChatRoutes, createChatService } from './index.js';

const { db, close } = createDb(TEST_DATABASE_URL);
const conversations = createConversationsService({ db });
const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
afterAll(close);

function buildApp(llm: LLMProvider, userId: string) {
  const app = createHttpApp(logger);
  app.use('/chat/*', createIdentityMiddleware({ devUserId: userId }));
  app.route(
    '/chat',
    createChatRoutes(createChatService({ llm, conversations, model: 'test-model' })),
  );
  return app;
}

const newUser = () => `user-${randomUUID()}`;

function post(app: ReturnType<typeof buildApp>, body: unknown) {
  return app.request('/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/** Parse an SSE body into typed events, validating each against the contract. */
function parseSse(raw: string): SseEvent[] {
  return raw
    .split('\n\n')
    .filter((block) => block.trim())
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = block
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6))
        .join('\n');
      return SseEventSchema.parse({ event, data: JSON.parse(data) as unknown });
    });
}

async function chatEvents(app: ReturnType<typeof buildApp>, body: unknown) {
  const res = await post(app, body);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  return parseSse(await res.text());
}

function conversationIdOf(res: Response): string {
  const id = res.headers.get('x-conversation-id');
  if (!id) throw new Error('response has no x-conversation-id header');
  return id;
}

function doneOf(events: SseEvent[]) {
  const done = events.find((e) => e.event === 'done');
  if (done?.event !== 'done') throw new Error('no done event');
  return done.data;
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
    const app = buildApp(fakeWith({ when: 'leave', reply: 'You get twenty days' }), user);

    const events = await chatEvents(app, { message: 'how much leave do I get?' });

    const tokens = events.filter((e) => e.event === 'token').map((e) => e.data.text);
    expect(tokens.join('')).toBe('You get twenty days');
    expect(tokens.length).toBeGreaterThan(1); // really streamed, not one blob
    expect(events.at(-1)?.event).toBe('done');
    expect(events.filter((e) => e.event === 'done')).toHaveLength(1);

    const done = doneOf(events);
    expect(done.usage).toEqual({ promptTokens: 6, completionTokens: 4 });

    const history = await conversations.loadHistory(user, done.conversationId);
    expect(history.map((m) => [m.role, m.content, m.interrupted])).toEqual([
      ['user', 'how much leave do I get?', false],
      ['assistant', 'You get twenty days', false],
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
    expect(fake.calls[1]?.messages.map((m) => [m.role, m.content])).toEqual([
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

    expect(events.map((e) => e.event)).toEqual(['token', 'token', 'error']);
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

describe('known limit of layer 1: the model has no company identity', () => {
  it('"Tum kaun ho?" gets a generic answer, because nothing tells the model it is Acme\'s assistant', async () => {
    const user = newUser();
    // A real small model, given only this question, answers like this. The fake scripts that answer.
    const fake = fakeWith({
      when: 'kaun ho',
      reply:
        'Main ek AI language model hoon. Mujhe kisi company ke baare mein koi jaankari nahi hai.',
    });
    const events = await chatEvents(buildApp(fake, user), { message: 'Tum kaun ho?' });

    const answer = events
      .filter((e) => e.event === 'token')
      .map((e) => e.data.text)
      .join('');
    expect(answer).not.toMatch(/acme/i);

    // The cause: the only thing the model was given is the user's own words.
    const sent = fake.calls[0]?.messages ?? [];
    expect(sent).toEqual([{ role: 'user', content: 'Tum kaun ho?' }]);
    expect(sent.some((m) => m.role === 'system')).toBe(false);
    expect(JSON.stringify(sent)).not.toMatch(/acme/i);
    // Layer 2 fixes this with a system prompt; flip these assertions there.
  });
});
