import { afterEach, describe, expect, it } from 'vitest';
import { createFakeProvider, type FakeRule } from '../llm/index.js';
import { createInMemoryTelemetry } from '@company-ai/telemetry/testkit';
import { answerOf, doneOf, parseSse, post, withoutMarkers } from './chat.testkit.js';
import {
  buildPipeline,
  chunk,
  conversations,
  newUser,
  useKnowledgeBase,
} from './chat.pipeline.testkit.js';

useKnowledgeBase();

const stoppers: (() => void)[] = [];
afterEach(() => {
  for (const stop of stoppers.splice(0)) stop();
});

const QUESTION = 'what is the sick leave policy';
const oneClearMatch = () => Promise.resolve([chunk(0.9)]);

/** The model that was fine: it reads the documents it is shown and says what they say. */
const grounded = (model: string): FakeRule => ({
  when: /./,
  model,
  reply: (req) => {
    const context = withoutMarkers(req.messages.at(-1)?.content ?? '').replace(/\s+/g, ' ');
    return /10 sick leave days/.test(context)
      ? 'You get 10 sick leave days per year.'
      : 'I could not find that in the documents.';
  },
});
/** The cheaper replacement someone puts in MODEL_SMALL: fluent, confident and wrong. */
const worse = (model: string): FakeRule => ({
  when: /./,
  model,
  reply: 'You get 30 sick leave days per year, and you can carry them over forever.',
});

/** Ask one question; the events and the trace id the API answered with. */
async function ask(app: Parameters<typeof post>[0], message: string) {
  const res = await post(app, { message });
  expect(res.status).toBe(200);
  return { events: parseSse(await res.text()), traceId: res.headers.get('x-trace-id') };
}

/**
 * THE PROBLEM LAYER 7 LEFT, NOW FIXED (the test was flipped in layer 8). The model id is a setting
 * (MODEL_SMALL) and someone swaps it for a cheaper one. The answers still go wrong (a unit test cannot
 * stop that: the evals do, see evals/src/twist.test.ts), but now every answer says which model wrote
 * it, with which prompt, in which trace, so "yeh galat kyun bola? kal toh sahi tha" has an answer.
 */
describe('layer 7 problem, fixed: any answer leads to its model, prompt hash and trace', () => {
  it('MODEL_SMALL is swapped for a worse model: the wrong answer names the model and the trace', async () => {
    const telemetry = createInMemoryTelemetry();
    const models = { small: 'small-v1', big: 'big-v1' };
    const worseModels = { small: 'small-v2', big: 'big-v1' };
    const fake = createFakeProvider({
      rules: [grounded(models.small), worse(worseModels.small), grounded(models.big)],
    });
    const before = await buildPipeline({
      llm: fake,
      models,
      cache: false,
      retrieve: oneClearMatch,
      tracer: telemetry.tracerFor('api'),
    });
    const after = await buildPipeline({
      llm: fake,
      models: worseModels,
      cache: false,
      retrieve: oneClearMatch,
      tracer: telemetry.tracerFor('api'),
    });
    stoppers.push(before.stop, after.stop);
    const alice = newUser();

    const { events: good } = await ask(before.appFor(alice), QUESTION);
    const { events: bad, traceId } = await ask(after.appFor(alice), QUESTION);

    expect(after.usageRows.map((r) => r.model)).toEqual(['small-v2']); // the swapped model did answer
    // 1. the same question now gets a different, wrong answer (the policy says 10)
    expect(answerOf(good)).toBe('You get 10 sick leave days per year.');
    expect(answerOf(bad)).toContain('30 sick leave days');
    expect(answerOf(bad)).not.toContain('10 sick leave days');

    // 2. the stored answer names the model, the router tier, the prompt and the trace
    const [goodStored, badStored] = await Promise.all([
      conversations.loadHistory(alice, doneOf(good).conversationId),
      conversations.loadHistory(alice, doneOf(bad).conversationId),
    ]);
    const goodReply = goodStored.find((m) => m.role === 'assistant');
    const badReply = badStored.find((m) => m.role === 'assistant');
    expect(goodReply).toMatchObject({ model: 'small-v1', route: 'small' });
    expect(badReply).toMatchObject({ model: 'small-v2', route: 'small', traceId });
    expect(badReply?.promptHash).toBe(goodReply?.promptHash); // the prompt did not change: the model did
    expect(badReply?.traceId).toMatch(/^[0-9a-f]{32}$/);
    // ... and the same trace id leads to the model call that made it
    expect(after.usageRows).toMatchObject([{ model: 'small-v2', traceId }]);
    expect(badStored.find((m) => m.role === 'user')?.traceId).toBe(traceId);

    // 3. nothing failed in the pipeline itself: both turns completed normally. Only an eval catches this.
    expect(good.at(-1)?.event).toBe('done');
    expect(bad.at(-1)?.event).toBe('done');
    expect(after.audit.entries.some((e) => /error|fail|alert/i.test(JSON.stringify(e)))).toBe(
      false,
    );
  });
});
