import { afterEach, describe, expect, it } from 'vitest';
import { createFakeProvider, LLMProviderError } from '../llm/index.js';
import {
  answerOf,
  chatEvents,
  confirm,
  confirmationOf,
  doneOf,
  parseSse,
  post,
} from './chat.testkit.js';
import {
  buildPipeline,
  conversations,
  newUser,
  useKnowledgeBase,
} from './chat.pipeline.testkit.js';

/**
 * Layer 7, limits: a user cannot run up the bill (429 with Retry-After, before any model work), and two
 * turns of one conversation cannot interleave (409).
 */
useKnowledgeBase();

const stoppers: (() => void)[] = [];
afterEach(() => {
  for (const stop of stoppers.splice(0)) stop();
});
async function pipeline(...args: Parameters<typeof buildPipeline>) {
  const p = await buildPipeline(...args);
  stoppers.push(p.stop);
  return p;
}
const LIMITS = { requestsPerMinute: 1000, dailyTokens: 1_000_000, lockTtlMs: 5000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('rate limit and daily budget: 429 before any model work', () => {
  it('the request after the per-minute limit is a 429 with Retry-After and a clear code', async () => {
    const fake = createFakeProvider({ rules: [{ when: /./, reply: 'ok' }] });
    const p = await pipeline({
      llm: fake,
      limits: { ...LIMITS, requestsPerMinute: 3 },
      cache: false,
    });
    const app = p.appFor(newUser());
    for (const message of ['one question', 'two questions', 'three questions']) {
      const res = await post(app, { message });
      expect(res.status).toBe(200);
      await res.text(); // the model has answered when the stream has ended
    }
    const callsBefore = fake.calls.length;

    const res = await post(app, { message: 'a fourth question' });

    expect(res.status).toBe(429);
    const retryAfter = Number(res.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(20);
    expect(await res.json()).toMatchObject({ error: { code: 'rate_limited' } });
    expect(res.headers.get('x-conversation-id')).toBeNull(); // nothing was created
    expect(fake.calls.length).toBe(callsBefore); // and no model was asked
  });

  it('another user is not slowed down by it', async () => {
    const fake = createFakeProvider({ rules: [{ when: /./, reply: 'ok' }] });
    const p = await pipeline({
      llm: fake,
      limits: { ...LIMITS, requestsPerMinute: 1 },
      cache: false,
    });
    const busy = p.appFor(newUser());
    await (await post(busy, { message: 'first' })).text();
    expect((await post(busy, { message: 'second' })).status).toBe(429);
    expect((await post(p.appFor(newUser()), { message: 'hello' })).status).toBe(200);
  });

  it('a cache hit still counts as a request: the limit is about requests, not model calls', async () => {
    const fake = createFakeProvider({ rules: [{ when: /./, reply: 'Hello!' }] });
    const p = await pipeline({ llm: fake, limits: { ...LIMITS, requestsPerMinute: 2 } });
    await chatEvents(p.appFor(newUser()), { message: 'hi' }); // fills the cache
    const app = p.appFor(newUser());
    expect(doneOf(await chatEvents(app, { message: 'hi' })).cached).toBe(true);
    expect(doneOf(await chatEvents(app, { message: 'hi' })).cached).toBe(true);
    expect((await post(app, { message: 'hi' })).status).toBe(429);
  });

  it('the daily token budget: once used up, 429 with a Retry-After until the budget resets', async () => {
    const fake = createFakeProvider({ rules: [{ when: /./, reply: 'a reply of some length' }] });
    const p = await pipeline({ llm: fake, limits: { ...LIMITS, dailyTokens: 5 }, cache: false });
    const app = p.appFor(newUser());
    const first = await post(app, { message: 'first question' }); // costs more than 5 tokens
    expect(first.status).toBe(200);
    await first.text();

    const res = await post(app, { message: 'second question' });

    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: { code: 'daily_token_budget_exceeded' } });
    const seconds = Number(res.headers.get('retry-after'));
    expect(seconds).toBeGreaterThanOrEqual(1);
    expect(seconds).toBeLessThanOrEqual(24 * 3600);
  });

  it('cache hits cost no tokens, so they never use up the budget', async () => {
    const fake = createFakeProvider({ rules: [{ when: /./, reply: 'Hello!' }] });
    const p = await pipeline({ llm: fake, limits: { ...LIMITS, dailyTokens: 1_000_000 } });
    await chatEvents(p.appFor(newUser()), { message: 'hi' });
    expect(p.usageRows.at(-1)?.promptTokens).toBeGreaterThan(0);
    const before = p.usageRows.length;
    for (let i = 0; i < 5; i++) await chatEvents(p.appFor(newUser()), { message: 'hi' });
    expect(p.usageRows.slice(before).every((r) => r.promptTokens + r.completionTokens === 0)).toBe(
      true,
    );
  });

  it('the confirm endpoint is limited too (it carries on a model turn)', async () => {
    const fake = createFakeProvider({
      rules: [
        {
          when: 'apply',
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
      ],
    });
    const p = await pipeline({
      llm: fake,
      tools: true,
      limits: { ...LIMITS, requestsPerMinute: 1 },
    });
    const app = p.appFor(newUser());
    const first = await chatEvents(app, { message: 'apply for leave on 25 December' });
    const res = await confirm(app, { actionId: confirmationOf(first).actionId, approve: true });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).not.toBeNull();
  });
});

describe('one turn at a time per conversation', () => {
  /** A model that takes a while to answer, so a second request can arrive while it is writing. */
  const slow = () =>
    createFakeProvider({
      rules: [
        {
          when: 'slow',
          reply: Array.from({ length: 12 }, (_, i) => `word${i}`).join(' '),
          tokenDelayMs: 30,
        },
        { when: /./, reply: 'quick answer' },
      ],
    });

  async function startConversation(p: Awaited<ReturnType<typeof pipeline>>, user: string) {
    const events = await chatEvents(p.appFor(user), { message: 'how are you today' });
    return doneOf(events).conversationId;
  }

  it('a second concurrent turn is a 409 conversation_busy, and the history is not interleaved', async () => {
    const p = await pipeline({ llm: slow(), limits: LIMITS, cache: false });
    const user = newUser();
    const conversationId = await startConversation(p, user);
    const app = p.appFor(user);

    const running = await post(app, { message: 'slow please', conversationId }); // headers back: turn started
    expect(running.status).toBe(200);
    const blocked = await post(app, { message: 'a second message meanwhile', conversationId });

    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: { code: 'conversation_busy' } });
    const finished = await running.text();
    expect(finished).toContain('word11');

    // once the first turn is done the conversation is free again
    const next = await post(app, { message: 'and now this', conversationId });
    expect(next.status).toBe(200);
    await next.text();
    const history = await conversations.loadHistory(user, conversationId);
    expect(history.map((m) => `${m.role}: ${m.content.slice(0, 12)}`)).toEqual([
      'user: how are you ',
      'assistant: quick answer',
      'user: slow please',
      'assistant: word0 word1 ',
      'user: and now this',
      'assistant: quick answer',
    ]); // the blocked message is nowhere: not stored, not half-answered
  });

  it('different conversations of one user run side by side', async () => {
    const p = await pipeline({ llm: slow(), limits: LIMITS, cache: false });
    const user = newUser();
    const app = p.appFor(user);
    const a = await post(app, { message: 'slow one' });
    const b = await post(app, { message: 'slow two' });
    expect([a.status, b.status]).toEqual([200, 200]);
    await Promise.all([a.text(), b.text()]);
  });

  it('the lock is freed when the model fails mid-answer, and when the client leaves', async () => {
    const failing = createFakeProvider({
      rules: [
        {
          when: 'crash',
          reply: 'a b c d e f',
          failWith: new LLMProviderError('boom'),
          failAfterTokens: 2,
        },
        {
          when: 'slow',
          reply: Array.from({ length: 40 }, (_, i) => `w${i}`).join(' '),
          tokenDelayMs: 30,
        },
        { when: /./, reply: 'fine' },
      ],
    });
    const p = await pipeline({ llm: failing, limits: LIMITS, cache: false });
    const user = newUser();
    const conversationId = await startConversation(p, user);
    const app = p.appFor(user);

    const crashed = await post(app, { message: 'crash now', conversationId });
    expect(await crashed.text()).toContain('event: error');
    const again = await post(app, { message: 'still works', conversationId });
    expect(again.status).toBe(200);
    await again.text();

    const tabClosed = new AbortController();
    const abandoned = await app.request('/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'slow and abandoned', conversationId }),
      signal: tabClosed.signal,
    });
    await abandoned.body?.getReader().read();
    tabClosed.abort(); // the browser tab closed mid-answer
    let status = 409;
    for (let i = 0; i < 40 && status === 409; i++) {
      await sleep(50);
      const res = await post(app, { message: 'after the tab closed', conversationId });
      status = res.status;
      await res.text();
    }
    expect(status).toBe(200);
  });

  it("nobody can lock, or even probe, someone else's conversation", async () => {
    const p = await pipeline({ llm: slow(), limits: LIMITS, cache: false });
    const owner = newUser();
    const conversationId = await startConversation(p, owner);
    const running = await post(p.appFor(owner), { message: 'slow please', conversationId });

    const stranger = await post(p.appFor(newUser()), { message: 'let me in', conversationId });

    expect(stranger.status).toBe(404); // not "busy": that would tell them the conversation exists
    await running.text();
    expect((await post(p.appFor(owner), { message: 'owner again', conversationId })).status).toBe(
      200,
    );
  });

  it('confirming an action takes the same lock: 409 while a turn runs, and the action is not lost', async () => {
    const fake = createFakeProvider({
      rules: [
        {
          when: 'apply',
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
          reply: 'Applied.',
        },
        {
          when: 'slow',
          reply: Array.from({ length: 12 }, (_, i) => `word${i}`).join(' '),
          tokenDelayMs: 30,
        },
      ],
    });
    const p = await pipeline({ llm: fake, tools: true, limits: LIMITS, cache: false });
    const user = newUser();
    const app = p.appFor(user);
    const proposed = await post(app, { message: 'apply for leave on 25 December' });
    const conversationId = proposed.headers.get('x-conversation-id') ?? '';
    const { actionId } = confirmationOf(parseSse(await proposed.text()));

    const running = await post(app, { message: 'slow please', conversationId });
    const busy = await confirm(app, { actionId, approve: true });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ error: { code: 'conversation_busy' } });
    await running.text();

    // the refused confirmation did not use the action up
    const ok = await confirm(app, { actionId, approve: true });
    expect(ok.status).toBe(200);
    expect(answerOf(parseSse(await ok.text()))).toBe('Applied.');
  });
});
