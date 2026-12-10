import { afterEach, describe, expect, it } from 'vitest';
import { createFakeProvider, type FakeRule } from '../llm/index.js';
import { answerOf, chatEvents, doneOf, withoutMarkers } from './chat.testkit.js';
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

/**
 * THE PROBLEM THIS LAYER LEAVES (honest test). Layer 7 sends easy questions to a small model, and
 * the model id is a setting (MODEL_SMALL). Someone swaps it for a cheaper one. Nothing notices:
 * the answers change and become wrong, no record links a bad answer to the change, and CI is green.
 * Layer 8 (evals, and recording the model on every answer) fixes this.
 */
describe('problem it leaves: a model change silently changes the answers, and nothing notices', () => {
  it('MODEL_SMALL is swapped for a worse model: answers go wrong, with no trace and no failing check', async () => {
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
    });
    const after = await buildPipeline({
      llm: fake,
      models: worseModels,
      cache: false,
      retrieve: oneClearMatch,
    });
    stoppers.push(before.stop, after.stop);
    const alice = newUser();

    const good = await chatEvents(before.appFor(alice), { message: QUESTION });
    const bad = await chatEvents(after.appFor(alice), { message: QUESTION });

    expect(after.usageRows.map((r) => r.model)).toEqual(['small-v2']); // the swapped model did answer
    // 1. the same question now gets a different, wrong answer (the policy says 10)
    expect(answerOf(good)).toBe('You get 10 sick leave days per year.');
    expect(answerOf(bad)).toContain('30 sick leave days');
    expect(answerOf(bad)).not.toContain('10 sick leave days');

    // 2. no trace links the bad answer to the model change: the stored messages carry the same
    //    prompt version and hash, and say nothing about which model wrote them
    const [goodStored, badStored] = await Promise.all([
      conversations.loadHistory(alice, doneOf(good).conversationId),
      conversations.loadHistory(alice, doneOf(bad).conversationId),
    ]);
    const goodReply = goodStored.find((m) => m.role === 'assistant');
    const badReply = badStored.find((m) => m.role === 'assistant');
    expect(badReply?.promptHash).toBe(goodReply?.promptHash);
    expect(badReply?.promptVersion).toBe(goodReply?.promptVersion);
    expect(Object.keys(badReply ?? {})).not.toContain('model');
    expect(JSON.stringify(badReply)).not.toContain('small-v2');

    // 3. nothing failed: both turns completed normally, no error event, no alert, no check.
    expect(good.at(-1)?.event).toBe('done');
    expect(bad.at(-1)?.event).toBe('done');
    expect(after.audit.entries.some((e) => /error|fail|alert/i.test(JSON.stringify(e)))).toBe(
      false,
    );
  });
});
