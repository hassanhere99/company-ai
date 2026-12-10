import { describe, expect, it } from 'vitest';
import type { Msg } from '../llm/index.js';
import { estimateTokens, fitToBudget } from './chat.context.js';

/** n tokens by the estimate: 4 characters each. */
const text = (tokens: number) => 'x'.repeat(tokens * 4);
const user = (tokens: number): Msg => ({ role: 'user', content: text(tokens) });
const bot = (tokens: number): Msg => ({ role: 'assistant', content: text(tokens) });

describe('estimateTokens', () => {
  it('is chars / 4 rounded up', () => {
    expect([0, 1, 4, 5, 8].map((n) => estimateTokens('x'.repeat(n)))).toEqual([0, 1, 1, 2, 2]);
  });
});

describe('fitToBudget', () => {
  it('sends just system + current when the history is empty', () => {
    const r = fitToBudget({ system: text(10), history: [], current: 'hi', budgetTokens: 100 });
    expect(r.messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(r).toMatchObject({ droppedMessages: 0, overBudget: false, estimatedTokens: 11 });
  });

  it('keeps everything when it all fits', () => {
    const history = [user(5), bot(5)];
    const r = fitToBudget({ system: text(10), history, current: text(5), budgetTokens: 100 });
    expect(r.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(r.droppedMessages).toBe(0);
  });

  it('accepts an exact fit and drops the oldest message when one token over', () => {
    const history = [user(10), bot(20)];
    const exact = fitToBudget({ system: text(10), history, current: text(10), budgetTokens: 50 });
    expect(exact).toMatchObject({ droppedMessages: 0, estimatedTokens: 50 });

    const tight = fitToBudget({ system: text(10), history, current: text(10), budgetTokens: 49 });
    expect(tight.droppedMessages).toBe(1);
    expect(tight.messages.map((m) => m.content.length)).toEqual([40, 80, 40]);
    expect(tight.estimatedTokens).toBe(40);
  });

  it('drops oldest first and never half a message', () => {
    const history = [user(10), bot(10), user(10), bot(10)];
    const r = fitToBudget({ system: text(5), history, current: text(5), budgetTokens: 30 });
    // 10 for system + current leaves 20: the two newest history messages.
    expect(r.droppedMessages).toBe(2);
    expect(r.messages.slice(1, -1)).toEqual(history.slice(2));
    for (const m of r.messages.slice(1, -1)) expect(m.content.length).toBe(40); // untruncated
  });

  it('does not skip over a big message to keep an older small one', () => {
    const history = [user(2), bot(50), user(2)];
    const r = fitToBudget({ system: text(5), history, current: text(5), budgetTokens: 30 });
    expect(r.droppedMessages).toBe(2); // the small old one is not rescued past the big one
    expect(r.messages.slice(1, -1)).toEqual([history[2]]);
  });

  it('keeps a single huge history message out, but still answers the current one', () => {
    const r = fitToBudget({
      system: text(10),
      history: [user(10_000)],
      current: 'hello',
      budgetTokens: 100,
    });
    expect(r.droppedMessages).toBe(1);
    expect(r.messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(r.overBudget).toBe(false);
  });

  it('always keeps the current message even when it alone blows the budget', () => {
    const r = fitToBudget({
      system: text(10),
      history: [user(1), bot(1)],
      current: text(5000),
      budgetTokens: 100,
    });
    expect(r.droppedMessages).toBe(2);
    expect(r.messages).toHaveLength(2);
    expect(r.messages.at(-1)?.content).toHaveLength(20_000);
    expect(r.overBudget).toBe(true);
  });

  it('flags overBudget when system + current exceed the budget by one token', () => {
    const base = { system: text(10), history: [], current: text(10) };
    expect(fitToBudget({ ...base, budgetTokens: 20 }).overBudget).toBe(false);
    expect(fitToBudget({ ...base, budgetTokens: 19 }).overBudget).toBe(true);
  });

  it('does not mutate the history it was given', () => {
    const history = [user(5), bot(5)];
    const copy = structuredClone(history);
    fitToBudget({ system: 's', history, current: 'c', budgetTokens: 1 });
    expect(history).toEqual(copy);
  });
});
