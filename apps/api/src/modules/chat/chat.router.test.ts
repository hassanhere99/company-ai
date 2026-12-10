import type { SseEvent } from '@company-ai/contracts';
import { afterEach, describe, expect, it } from 'vitest';
import { createFakeProvider, LLMProviderError, type FakeRule } from '../llm/index.js';
import { answerOf, chatEvents, confirmEvents, confirmationOf, doneOf } from './chat.testkit.js';
import {
  buildPipeline,
  chunk,
  conversations,
  freshModels,
  newUser,
  useKnowledgeBase,
} from './chat.pipeline.testkit.js';

/**
 * Layer 7, the router: the cheapest model that can do the job, with ONE retry on the big model when
 * the small one fails. Every model call is a usage row.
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

const strongDocs = () => Promise.resolve([chunk(0.9)]); // a clear match for the question
const nothing = () => Promise.resolve([]);
const QUESTION = 'what is the sick leave policy';
const BIG_ANSWER = 'You get 10 sick leave days per year [1].';
const tokensOf = (events: SseEvent[]) => events.filter((e) => e.event === 'token');

describe('which model answers', () => {
  const cases: { message: string; tier: 'small' | 'big'; tools: boolean; why: string }[] = [
    { message: 'hi', tier: 'small', tools: false, why: 'a greeting never needs tools' },
    { message: 'salam, kya haal hai?', tier: 'small', tools: false, why: 'Roman Urdu small talk' },
    { message: 'شکریہ', tier: 'small', tools: false, why: 'Urdu small talk' },
    {
      message: QUESTION,
      tier: 'small',
      tools: false,
      why: 'a strong match: the small model can read it out',
    },
    {
      message: 'meri leave kitni hai',
      tier: 'big',
      tools: true,
      why: 'a personal question needs a tool',
    },
    {
      message: 'apply leave for 25 Dec',
      tier: 'big',
      tools: true,
      why: 'an action needs a write tool',
    },
    { message: 'CEO ki salary kitni hai?', tier: 'big', tools: true, why: 'pay is a lookup' },
  ];

  it.each(cases)('$message -> $tier model ($why)', async ({ message, tier, tools }) => {
    const fake = createFakeProvider({ rules: [{ when: /./, reply: 'ok' }] });
    const p = await pipeline({ llm: fake, tools: true, retrieve: strongDocs, cache: false });
    await chatEvents(p.appFor(newUser()), { message });
    const call = fake.calls[0];
    expect(call?.model).toBe(tier === 'small' ? p.models.small : p.models.big);
    // Whenever tools are shown the model is the big one: a small turn is shown none.
    expect(Boolean(call?.tools?.length)).toBe(tools);
    expect(p.usageRows[0]).toMatchObject({ route: tier, cacheResult: 'skipped' });
  });

  it('writes the router reason on every row, so a bill can be explained', async () => {
    const fake = createFakeProvider({ rules: [{ when: /./, reply: 'ok' }] });
    const p = await pipeline({ llm: fake, retrieve: strongDocs });
    await chatEvents(p.appFor(newUser()), { message: 'hello' });
    await chatEvents(p.appFor(newUser()), { message: QUESTION });
    expect(p.usageRows.map((r) => r.reason)).toEqual(['smalltalk', 'strong_context']);
  });

  it('a long conversation moves to the big model', async () => {
    const fake = createFakeProvider({ rules: [{ when: /./, reply: 'ok' }] });
    const p = await pipeline({ llm: fake, retrieve: strongDocs, cache: false });
    const app = p.appFor(newUser());
    let conversationId: string | undefined;
    for (let i = 0; i < 5; i++) {
      const events = await chatEvents(app, {
        message: `${QUESTION} ${'again '.repeat(i)}`,
        ...(conversationId ? { conversationId } : {}),
      });
      conversationId = doneOf(events).conversationId;
    }
    // turns 1-4 (0, 2, 4, 6 earlier messages) small; the fifth has 8 earlier messages
    expect(fake.calls.map((c) => c.model === p.models.big)).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(p.usageRows.at(-1)).toMatchObject({ route: 'big', reason: 'long_conversation' });
  });
});

describe('escalation: one retry on the big model, never more', () => {
  const smallSays = (
    models: { small: string; big: string },
    reply: FakeRule['reply'],
    extra: Partial<FakeRule> = {},
  ): FakeRule => ({
    when: /./,
    model: models.small,
    reply,
    ...extra,
  });
  const bigSays = (models: { small: string; big: string }, reply: string): FakeRule => ({
    when: /./,
    model: models.big,
    reply,
  });

  it('a small "I don\'t know" while retrieval found strong context is retried on the big model, and the client never sees the refusal', async () => {
    const models = freshModels();
    const fake = createFakeProvider({
      rules: [
        smallSays(models, "I don't know the answer to that, sorry."),
        bigSays(models, BIG_ANSWER),
      ],
    });
    const p = await pipeline({ llm: fake, models, retrieve: strongDocs });
    const user = newUser();

    const events = await chatEvents(p.appFor(user), { message: QUESTION });

    expect(fake.calls.map((c) => c.model)).toEqual([models.small, models.big]);
    expect(answerOf(events)).toBe(BIG_ANSWER); // not one token of the refusal
    expect(JSON.stringify(tokensOf(events))).not.toContain("don't know");
    expect(p.usageRows).toHaveLength(2); // both calls are recorded
    expect(p.usageRows[0]).toMatchObject({
      model: models.small,
      route: 'small',
      outcome: 'refusal',
      escalated: false,
      reason: 'strong_context',
    });
    expect(p.usageRows[1]).toMatchObject({
      model: models.big,
      route: 'big',
      outcome: 'ok',
      escalated: true,
      reason: 'escalated_refusal',
    });
    // the user's history holds the answer they saw, once
    const history = await conversations.loadHistory(user, doneOf(events).conversationId);
    expect(history.filter((m) => m.role === 'assistant').map((m) => m.content)).toEqual([
      BIG_ANSWER,
    ]);
    // and the done event counts what both calls cost
    expect(doneOf(events).usage.promptTokens).toBeGreaterThan(0);
  });

  it("also when the small model's refusal runs long enough that the start was held and abandoned", async () => {
    const models = freshModels();
    const long = `I do not know. ${'Unfortunately there is nothing further I can add here. '.repeat(20)}`;
    const fake = createFakeProvider({
      rules: [smallSays(models, long), bigSays(models, BIG_ANSWER)],
    });
    const p = await pipeline({ llm: fake, models, retrieve: strongDocs });

    const events = await chatEvents(p.appFor(newUser()), { message: QUESTION });

    expect(answerOf(events)).toBe(BIG_ANSWER);
    expect(fake.calls).toHaveLength(2);
    expect(p.usageRows[0]).toMatchObject({ outcome: 'refusal' });
  });

  it('an empty small answer is retried on the big model', async () => {
    const models = freshModels();
    const fake = createFakeProvider({
      rules: [smallSays(models, ''), bigSays(models, BIG_ANSWER)],
    });
    const p = await pipeline({ llm: fake, models, retrieve: nothing });
    const events = await chatEvents(p.appFor(newUser()), { message: QUESTION });
    expect(answerOf(events)).toBe(BIG_ANSWER);
    expect(p.usageRows.map((r) => [r.model === models.big, r.outcome, r.escalated])).toEqual([
      [false, 'empty', false],
      [true, 'ok', true],
    ]);
  });

  it('a small model that fails before saying anything is retried on the big model', async () => {
    const models = freshModels();
    const fake = createFakeProvider({
      rules: [
        smallSays(models, 'never sent', {
          failWith: new LLMProviderError('connection reset 10.1.1.1'),
        }),
        bigSays(models, BIG_ANSWER),
      ],
    });
    const p = await pipeline({ llm: fake, models, retrieve: nothing });
    const events = await chatEvents(p.appFor(newUser()), { message: QUESTION });
    expect(answerOf(events)).toBe(BIG_ANSWER);
    expect(p.usageRows[0]).toMatchObject({ outcome: 'error', escalated: false });
    expect(p.usageRows[1]).toMatchObject({
      outcome: 'ok',
      escalated: true,
      reason: 'escalated_error',
    });
  });

  it('never twice: if the big model refuses as well, that refusal is the answer', async () => {
    const models = freshModels();
    const fake = createFakeProvider({
      rules: [
        smallSays(models, "I don't know."),
        bigSays(models, "I don't know either, please ask HR."),
      ],
    });
    const p = await pipeline({ llm: fake, models, retrieve: strongDocs });
    const events = await chatEvents(p.appFor(newUser()), { message: QUESTION });
    expect(fake.calls).toHaveLength(2); // not 3
    expect(answerOf(events)).toBe("I don't know either, please ask HR.");
    expect(p.usageRows.filter((r) => r.escalated)).toHaveLength(1);
  });

  it('if the retry fails too, the user gets the fixed error, not a loop', async () => {
    const models = freshModels();
    const fake = createFakeProvider({
      rules: [
        smallSays(models, 'x', { failWith: new LLMProviderError('boom') }),
        { when: /./, model: models.big, reply: 'x', failWith: new LLMProviderError('boom again') },
      ],
    });
    const p = await pipeline({ llm: fake, models, retrieve: nothing });
    const events = await chatEvents(p.appFor(newUser()), { message: QUESTION });
    expect(events.at(-1)).toMatchObject({ event: 'error', data: { code: 'llm_error' } });
    expect(fake.calls).toHaveLength(2);
  });

  it('a small "I don\'t know" with NO strong context is a legitimate answer: not retried', async () => {
    const models = freshModels();
    const fake = createFakeProvider({
      rules: [smallSays(models, "I don't know, please ask HR."), bigSays(models, BIG_ANSWER)],
    });
    const p = await pipeline({ llm: fake, models, retrieve: nothing });
    const events = await chatEvents(p.appFor(newUser()), { message: QUESTION });
    expect(answerOf(events)).toBe("I don't know, please ask HR.");
    expect(fake.calls).toHaveLength(1);
    expect(p.usageRows[0]).toMatchObject({ outcome: 'ok', escalated: false });
  });

  it('a failure after tokens were already streamed cannot be retried: the client has seen them', async () => {
    const models = freshModels();
    const fake = createFakeProvider({
      rules: [
        smallSays(models, 'The sick leave policy says that you get ten days', {
          failWith: new LLMProviderError('boom'),
          failAfterTokens: 4,
        }),
        bigSays(models, BIG_ANSWER),
      ],
    });
    const p = await pipeline({ llm: fake, models, retrieve: nothing });
    const events = await chatEvents(p.appFor(newUser()), { message: QUESTION });
    expect(events.at(-1)?.event).toBe('error');
    expect(answerOf(events)).toBe('The sick leave policy '); // what was said before it failed
    expect(fake.calls).toHaveLength(1);
  });

  it('a normal small answer streams through unchanged, held start included, in one call', async () => {
    const models = freshModels();
    const answer = `Sick leave is 10 days a year [1]. ${'It does not carry forward to the next year. '.repeat(15)}`;
    const fake = createFakeProvider({ rules: [smallSays(models, answer)] });
    const p = await pipeline({ llm: fake, models, retrieve: strongDocs });
    const events = await chatEvents(p.appFor(newUser()), { message: QUESTION });
    expect(answerOf(events)).toBe(answer);
    expect(fake.calls).toHaveLength(1);
    expect(tokensOf(events).length).toBeGreaterThan(5); // many events, not one lump
  });

  it('the escalated answer is what gets cached, credited to the big model', async () => {
    const models = freshModels();
    const fake = createFakeProvider({
      rules: [smallSays(models, "I don't know."), bigSays(models, BIG_ANSWER)],
    });
    const p = await pipeline({ llm: fake, models, retrieve: strongDocs });
    await chatEvents(p.appFor(newUser()), { message: QUESTION });
    const second = await chatEvents(p.appFor(newUser()), { message: QUESTION });
    expect(doneOf(second).cached).toBe(true);
    expect(answerOf(second)).toBe(BIG_ANSWER);
    expect(p.usageRows.at(-1)).toMatchObject({ cacheResult: 'exact', model: models.big });
  });
});

describe('a write action that a human approved resumes on the big model', () => {
  it('records the resumed call with the tool_turn_resumed reason', async () => {
    const models = freshModels();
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
          reply: 'Your leave is applied.',
        },
      ],
    });
    const p = await pipeline({ llm: fake, models, tools: true });
    const app = p.appFor(newUser());
    const first = await chatEvents(app, { message: 'apply for leave on 25 December' });
    const { actionId } = confirmationOf(first);
    const resumed = await confirmEvents(app, { actionId, approve: true });

    expect(answerOf(resumed)).toBe('Your leave is applied.');
    expect(fake.calls.map((c) => c.model)).toEqual([models.big, models.big]);
    expect(p.usageRows.map((r) => r.reason)).toEqual(['write_tool_likely', 'tool_turn_resumed']);
    expect(p.usageRows.map((r) => r.cacheResult)).toEqual(['miss', 'skipped']);
    expect(doneOf(resumed).cached).toBe(false);
  });
});
