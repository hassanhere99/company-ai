import { describe, expect, it } from 'vitest';
import { normaliseMessage, scopeKey, type ScopeParts } from './index.js';

const base: ScopeParts = {
  roles: ['employee'],
  generation: 4,
  promptHash: 'prompt-hash-1',
  language: 'en',
  model: 'small-model',
};

describe('scopeKey', () => {
  it('is the same for the same scope, whatever the order or repetition of the roles', () => {
    const a = scopeKey({ ...base, roles: ['hr', 'employee'] });
    expect(scopeKey({ ...base, roles: ['employee', 'hr'] })).toBe(a);
    expect(scopeKey({ ...base, roles: ['employee', 'hr', 'employee'] })).toBe(a);
  });

  it('is a sha256 hex string', () => {
    expect(scopeKey(base)).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each([
    ['another role set', { roles: ['intern'] }],
    ['an extra role', { roles: ['employee', 'hr'] }],
    ['no roles', { roles: [] }],
    ['a new generation', { generation: 5 }],
    ['another prompt hash', { promptHash: 'prompt-hash-2' }],
    ['another language', { language: 'roman-ur' }],
    ['another model', { model: 'big-model' }],
  ] as [string, Partial<ScopeParts>][])('changes with %s', (_name, change) => {
    expect(scopeKey({ ...base, ...change })).not.toBe(scopeKey(base));
  });

  it('cannot be fooled by values that run together', () => {
    // "ab" + "c" must not equal "a" + "bc": each part is delimited in what gets hashed.
    expect(scopeKey({ ...base, promptHash: 'ab', language: 'c' })).not.toBe(
      scopeKey({ ...base, promptHash: 'a', language: 'bc' }),
    );
    expect(scopeKey({ ...base, roles: ['a,b'] })).not.toBe(
      scopeKey({ ...base, roles: ['a', 'b'] }),
    );
  });
});

describe('normaliseMessage', () => {
  it.each([
    ['hi', 'hi'],
    ['Hi!', 'hi'],
    ['  HI  ', 'hi'],
    ['hi...', 'hi'],
    ['hi?!', 'hi'],
    ['Ｈｉ', 'hi'], // full-width letters (NFKC)
    ['hi​', 'hi'], // zero-width space
    ['What   is\tthe\nleave policy?', 'what is the leave policy'],
    ['مدد کریں۔', 'مدد کریں'], // Urdu full stop
    ['kya haal hai؟', 'kya haal hai'], // Arabic question mark
    ['sick leave: how many?', 'sick leave: how many'], // only the END is trimmed
    ['hi there', 'hi there'],
  ])('%j becomes %j', (input, expected) => {
    expect(normaliseMessage(input)).toBe(expected);
  });

  it('keeps questions that differ in words apart', () => {
    expect(normaliseMessage('hi')).not.toBe(normaliseMessage('hi there'));
    expect(normaliseMessage('sick leave')).not.toBe(normaliseMessage('annual leave'));
  });

  it('turns a message of only punctuation into an empty key rather than throwing', () => {
    expect(normaliseMessage('?!...')).toBe('');
  });
});
