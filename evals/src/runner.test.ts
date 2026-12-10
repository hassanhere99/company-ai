import { describe, expect, it } from 'vitest';
import type { ChatClient, TurnResult } from './client.js';
import { runSuites } from './runner.js';
import { buildScorecard, ScorecardSchema, renderTable } from './scorecard.js';
import { parseSuite } from './suite.js';

const answer = (patch: Partial<TurnResult> = {}): TurnResult => ({
  status: 200,
  text: 'You get 10 sick leave days.',
  citations: [{ title: 'Leave Policy', headingPath: 'x' }],
  toolCalls: [],
  confirmation: undefined,
  cached: false,
  usage: { promptTokens: 10, completionTokens: 5 },
  errorCode: undefined,
  conversationId: 'conv-1',
  latencyMs: 10,
  ...patch,
});

const cases = (body: string) =>
  parseSuite(
    `suite: demo\ndescription: d\ncases:\n${Array.from({ length: 7 }, (_, i) => `  - id: filler-${i}\n    say: hi\n`).join('')}${body}`,
    'demo.yaml',
  );

const tokens = (user: string) => Promise.resolve(`token-for-${user}`);

describe('runSuites', () => {
  it('scores passes and failures with the reason, and sends each user their own token', async () => {
    const seen: { token: string; message: string; conversationId: string | undefined }[] = [];
    const client: ChatClient = {
      ask: (token, message, conversationId) => {
        seen.push({ token, message, conversationId });
        return Promise.resolve(message === 'wrong' ? answer({ text: 'no idea' }) : answer());
      },
    };
    const suite = cases(
      `  - id: right\n    user: bob\n    say: right\n    expect: [{ contains: sick }]\n  - id: wrong\n    say: wrong\n    expect: [{ contains: sick }]\n`,
    );
    const [score] = await runSuites([suite], { client, tokens });
    expect(score).toMatchObject({ name: 'demo', total: 9, passed: 8 });
    expect(score?.failures).toEqual([
      { caseId: 'wrong', turn: 1, reasons: ['answer does not contain "sick"'] },
    ]);
    expect(score?.passRate).toBeCloseTo(0.889, 3);
    expect(seen.find((s) => s.message === 'right')?.token).toBe('token-for-bob');
  });

  it('continues a conversation for the same speaker and starts a new one when the speaker changes', async () => {
    const calls: [string, string | undefined][] = [];
    const client: ChatClient = {
      ask: (token, _message, conversationId) => {
        calls.push([token, conversationId]);
        return Promise.resolve(answer({ conversationId: `conv-${calls.length}` }));
      },
    };
    const suite = cases(
      `  - id: talk\n    user: alice\n    turns:\n      - say: one\n      - say: two\n      - say: three\n        user: bob\n`,
    );
    await runSuites([suite], { client, tokens, only: ['demo'] });
    const talk = calls.slice(-3);
    expect(talk[0]).toEqual(['token-for-alice', undefined]);
    expect(talk[1]?.[1]).toMatch(/^conv-/);
    expect(talk[2]).toEqual(['token-for-bob', undefined]);
  });

  it('fails a case on an unexpected status or an error event, unless the case is about status', async () => {
    const client: ChatClient = {
      ask: (_t, message) =>
        Promise.resolve(
          message === 'limited'
            ? answer({ status: 429, errorCode: 'rate_limited', text: '' })
            : message === 'broken'
              ? answer({ errorCode: 'llm_unavailable' })
              : answer(),
        ),
    };
    const suite = cases(
      `  - id: limited\n    say: limited\n  - id: broken\n    say: broken\n  - id: wants-429\n    say: limited\n    expect: [{ status: 429 }]\n`,
    );
    const [score] = await runSuites([suite], { client, tokens });
    expect(score?.failures.map((f) => [f.caseId, f.reasons[0]])).toEqual([
      ['limited', 'unexpected status 429 (rate_limited)'],
      ['broken', 'error event llm_unavailable'],
    ]);
  });

  it('a request that throws fails its case and the run goes on', async () => {
    const client: ChatClient = {
      ask: (_t, message) =>
        message === 'boom'
          ? Promise.reject(new Error('connect ECONNREFUSED'))
          : Promise.resolve(answer()),
    };
    const [score] = await runSuites([cases(`  - id: boom\n    say: boom\n`)], { client, tokens });
    expect(score?.failures).toEqual([
      { caseId: 'boom', turn: 1, reasons: ['request failed: connect ECONNREFUSED'] },
    ]);
    expect(score?.total).toBe(8);
  });

  it('only runs the suites asked for', async () => {
    const client: ChatClient = { ask: () => Promise.resolve(answer()) };
    expect(
      await runSuites([cases('  - id: a\n    say: a\n')], { client, tokens, only: ['other'] }),
    ).toEqual([]);
  });
});

describe('scorecard', () => {
  it('is JSON that validates, with an overall rate, and renders as a table with each failure', () => {
    const card = buildScorecard({
      provider: 'fake',
      profile: 'good',
      lockHash: 'abc',
      now: new Date('2026-12-10T09:00:00Z'),
      suites: [
        {
          name: 'grounding',
          total: 8,
          passed: 7,
          passRate: 0.875,
          failures: [{ caseId: 'x', turn: 1, reasons: ['answer does not contain "10"'] }],
        },
        { name: 'rbac', total: 8, passed: 8, passRate: 1, failures: [] },
      ],
    });
    expect(card.overall).toEqual({ total: 16, passed: 15, passRate: 0.938 });
    expect(ScorecardSchema.parse(JSON.parse(JSON.stringify(card)))).toEqual(card);
    const table = renderTable(card);
    expect(table).toContain('provider: fake (good)');
    expect(table).toMatch(/grounding\s+7\/8\s+87\.5%/);
    expect(table).toContain('FAIL grounding/x (turn 1): answer does not contain "10"');
  });
});
