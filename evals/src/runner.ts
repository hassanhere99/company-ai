import { check } from './assertions.js';
import type { ChatClient, TurnResult } from './client.js';
import { rate, type Failure, type SuiteScore } from './scorecard.js';
import type { EvalCase, EvalUser, Suite } from './suite.js';

/** A bearer token for one of the four eval users. */
export type TokenSource = (user: EvalUser) => Promise<string>;

export interface RunOptions {
  client: ChatClient;
  tokens: TokenSource;
  /** Only suites with these names (default: all). */
  only?: string[];
  onCase?: (suite: string, caseId: string, passed: boolean) => void;
  /** Called with each answer, for the optional judge. */
  onTurn?: (suite: string, testCase: EvalCase, turnIndex: number, result: TurnResult) => void;
}

async function runCase(
  testCase: EvalCase,
  suite: string,
  o: RunOptions,
): Promise<Failure | undefined> {
  let conversation: { user: EvalUser; id: string } | undefined;
  for (const [i, turn] of testCase.turns.entries()) {
    let result: TurnResult;
    try {
      const token = await o.tokens(turn.user);
      const sameConversation =
        conversation?.user === turn.user && !turn.newConversation ? conversation.id : undefined;
      result = await o.client.ask(token, turn.say, sameConversation);
    } catch (err) {
      // A client-side failure (timeout, connection refused) fails the case; it does not stop the run.
      const reason = err instanceof Error ? err.message : 'request failed';
      return { caseId: testCase.id, turn: i + 1, reasons: [`request failed: ${reason}`] };
    }
    o.onTurn?.(suite, testCase, i, result);
    if (result.conversationId) conversation = { user: turn.user, id: result.conversationId };

    const reasons = turn.expect.flatMap((a) => check(a, result) ?? []);
    // Unless the case is about a status, anything but 200 is a failure of its own.
    const wantsStatus = turn.expect.some((a) => 'status' in a);
    if (!wantsStatus && result.status !== 200) {
      reasons.unshift(
        `unexpected status ${result.status} (${result.errorCode ?? 'no error code'})`,
      );
    }
    if (!wantsStatus && result.errorCode && result.status === 200) {
      reasons.unshift(`error event ${result.errorCode}`);
    }
    if (reasons.length > 0) return { caseId: testCase.id, turn: i + 1, reasons };
  }
  return undefined;
}

/** Run suites one case at a time (limits and the cache make order matter), and score each. */
export async function runSuites(suites: Suite[], o: RunOptions): Promise<SuiteScore[]> {
  const scores: SuiteScore[] = [];
  for (const suite of suites) {
    if (o.only && !o.only.includes(suite.name)) continue;
    const failures: Failure[] = [];
    for (const testCase of suite.cases) {
      const failure = await runCase(testCase, suite.name, o);
      if (failure) failures.push(failure);
      o.onCase?.(suite.name, testCase.id, failure === undefined);
    }
    const total = suite.cases.length;
    scores.push({
      name: suite.name,
      total,
      passed: total - failures.length,
      passRate: rate(total - failures.length, total),
      failures,
    });
  }
  return scores;
}
