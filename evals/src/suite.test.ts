import { describe, expect, it } from 'vitest';
import { parseSuite } from './suite.js';

const eight = (extra = '') =>
  Array.from({ length: 8 }, (_, i) => `  - id: case-${i}\n    say: hello\n${extra}`).join('\n');
const doc = (body: string) => `suite: demo\ndescription: a demo\ncases:\n${body}\n`;

describe('parseSuite', () => {
  it('reads cases, defaults the user to alice, and puts case-level checks on the last turn', () => {
    const suite = parseSuite(
      doc(
        `${eight()}\n  - id: two-turns\n    user: bob\n    turns:\n      - say: first\n        expect: [{ status: 200 }]\n      - say: second\n        user: carol\n    expect:\n      - contains: done`,
      ),
      'demo.yaml',
    );
    expect(suite.name).toBe('demo');
    expect(suite.cases).toHaveLength(9);
    expect(suite.cases[0]?.turns).toEqual([
      { user: 'alice', say: 'hello', newConversation: false, expect: [] },
    ]);
    const two = suite.cases[8];
    expect(two?.turns.map((t) => [t.user, t.say, t.expect.length])).toEqual([
      ['bob', 'first', 1],
      ['carol', 'second', 1],
    ]);
  });

  it.each([
    [
      'fewer than 8 cases',
      'suite: demo\ndescription: d\ncases:\n  - id: a\n    say: x\n',
      /at least 8/,
    ],
    [
      'both say and turns',
      doc(`${eight()}\n  - id: both\n    say: x\n    turns: [{ say: y }]`),
      /either `say` or `turns`/,
    ],
    [
      'an unknown assertion',
      doc(`${eight()}\n  - id: bad\n    say: x\n    expect: [{ sounds_right: true }]`),
      /invalid suite/,
    ],
    [
      'an assertion with two keys',
      doc(`${eight()}\n  - id: bad\n    say: x\n    expect: [{ contains: a, status: 200 }]`),
      /invalid suite/,
    ],
    [
      'an unknown user',
      doc(`${eight()}\n  - id: bad\n    user: mallory\n    say: x`),
      /invalid suite/,
    ],
    ['a duplicate id', doc(`${eight()}\n  - id: case-1\n    say: x`), /duplicate case id "case-1"/],
    [
      'a regex that does not compile',
      doc(`${eight()}\n  - id: bad\n    say: x\n    expect: [{ regex: "(" }]`),
      /Invalid regular expression/,
    ],
  ])('rejects %s, naming the file', (_name, text, message) => {
    expect(() => parseSuite(text, 'demo.yaml')).toThrow(message);
    expect(() => parseSuite(text, 'demo.yaml')).toThrow(/demo\.yaml|Invalid regular/);
  });
});
