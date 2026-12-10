import { describe, expect, it } from 'vitest';
import { checkCacheable, type CacheabilityFacts } from './index.js';

/** A turn that is fine to cache; each test breaks exactly one rule. */
const clean: CacheabilityFacts = {
  historyMessages: 0,
  inputDecision: 'allow',
  toolCalls: 0,
  completion: 'completed',
  answer: 'Sick leave is 10 days a year [1].',
  askerIdentifiers: ['Alice Khan', 'alice.khan@acme.test'],
};

describe('checkCacheable: one test per rule', () => {
  it('accepts a first turn, with no tools, from an unflagged input, completed, naming nobody', () => {
    expect(checkCacheable(clean)).toEqual({ cacheable: true });
  });

  it('rule: only the first turn. A follow-up depends on what came before it', () => {
    expect(checkCacheable({ ...clean, historyMessages: 2 })).toEqual({
      cacheable: false,
      reason: 'follow_up',
    });
    expect(checkCacheable({ ...clean, historyMessages: 1 })).toMatchObject({ reason: 'follow_up' });
  });

  it('rule: no flagged input', () => {
    expect(checkCacheable({ ...clean, inputDecision: 'flag' })).toEqual({
      cacheable: false,
      reason: 'flagged_input',
    });
  });

  it('rule: no blocked input either (it never reaches a model, and must never be stored or served)', () => {
    expect(checkCacheable({ ...clean, inputDecision: 'block' })).toEqual({
      cacheable: false,
      reason: 'flagged_input',
    });
  });

  it('rule: no tool calls, used or only proposed (a write waiting for approval counts)', () => {
    expect(checkCacheable({ ...clean, toolCalls: 1 })).toEqual({
      cacheable: false,
      reason: 'used_tools',
    });
    expect(checkCacheable({ ...clean, toolCalls: 3 })).toMatchObject({ reason: 'used_tools' });
  });

  it.each(['interrupted', 'canary_cut', 'error'] as const)(
    'rule: the answer must have completed normally (%s is not)',
    (completion) => {
      expect(checkCacheable({ ...clean, completion })).toEqual({
        cacheable: false,
        reason: 'incomplete',
      });
    },
  );

  it('rule: an empty answer is nothing to serve', () => {
    expect(checkCacheable({ ...clean, answer: '' })).toEqual({
      cacheable: false,
      reason: 'empty_answer',
    });
    expect(checkCacheable({ ...clean, answer: '  \n ' })).toMatchObject({ reason: 'empty_answer' });
  });

  describe('rule: an answer that names the asker is about them, not about the question', () => {
    it.each([
      'Hello Alice! Sick leave is 10 days.',
      'Hi alice, sick leave is 10 days.',
      'Dear Alice Khan, sick leave is 10 days.',
      'Your email alice.khan@acme.test is on file.',
      'Sent to alice.khan.',
      'Khan sahab, aap ko 10 din milte hain.',
    ])('%s', (answer) => {
      expect(checkCacheable({ ...clean, answer })).toEqual({
        cacheable: false,
        reason: 'names_asker',
      });
    });

    it('does not take the company domain of an email for the asker: "acme" is in every answer', () => {
      const facts = { ...clean, answer: 'Ask the Acme helpdesk. Sick leave is 10 days.' };
      expect(checkCacheable(facts)).toEqual({ cacheable: true });
    });

    it('matches whole words only: "malice" and "Alicante" are not Alice', () => {
      expect(checkCacheable({ ...clean, answer: 'No malice intended. Alicante is far.' })).toEqual({
        cacheable: true,
      });
    });

    it('ignores identifiers too short to mean anything, and empty ones', () => {
      const facts = {
        ...clean,
        answer: 'Al is not here, and a is a letter.',
        askerIdentifiers: ['Al', '', ' '],
      };
      expect(checkCacheable(facts)).toEqual({ cacheable: true });
    });

    it('handles a name with regex characters without throwing', () => {
      const facts = {
        ...clean,
        askerIdentifiers: ['(Bob) [the+builder]*'],
        answer: 'It is 10 days.',
      };
      expect(checkCacheable(facts)).toEqual({ cacheable: true });
    });
  });

  it('the first rule that fails is reported (a flagged follow-up is a follow-up)', () => {
    expect(
      checkCacheable({ ...clean, historyMessages: 4, inputDecision: 'flag', toolCalls: 2 }),
    ).toMatchObject({ reason: 'follow_up' });
  });
});
