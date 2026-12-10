import { createChatClient, type TurnResult } from './client.js';
import { judge, loadDocuments, type JudgeOptions } from './judge.js';
import { runSuites, type TokenSource } from './runner.js';
import { buildScorecard, type Scorecard } from './scorecard.js';
import type { Suite } from './suite.js';

export interface RunEvalsOptions {
  suites: Suite[];
  apiUrl: string;
  tokens: TokenSource;
  provider: string;
  profile?: string | undefined;
  lockHash?: string | undefined;
  only?: string[] | undefined;
  /** Also ask a local model whether each grounded answer is supported by the documents it cited. */
  judge?: (JudgeOptions & { docsDir: string }) | undefined;
  /** Progress, one line per case. */
  log?: (line: string) => void;
}

/** The suite whose answers the judge reads: the ones that claim facts from documents. */
const JUDGED_SUITE = 'grounding';

/** Run the suites against an API over HTTP and return the scorecard. */
export async function runEvals(o: RunEvalsOptions): Promise<Scorecard> {
  const toJudge: { caseId: string; question: string; result: TurnResult }[] = [];
  const suites = await runSuites(o.suites, {
    client: createChatClient(o.apiUrl),
    tokens: o.tokens,
    ...(o.only ? { only: o.only } : {}),
    onCase: (suite, id, passed) => o.log?.(`${passed ? 'pass' : 'FAIL'} ${suite}/${id}`),
    onTurn: (suite, testCase, index, result) => {
      const turn = testCase.turns[index];
      if (o.judge && suite === JUDGED_SUITE && turn && result.status === 200) {
        toJudge.push({ caseId: testCase.id, question: turn.say, result });
      }
    },
  });
  const card = buildScorecard({
    provider: o.provider,
    profile: o.profile,
    lockHash: o.lockHash,
    suites,
  });
  if (o.judge) card.judge = await judgeAll(o.judge, toJudge, o.log);
  return card;
}

async function judgeAll(
  options: JudgeOptions & { docsDir: string },
  items: { caseId: string; question: string; result: TurnResult }[],
  log: ((line: string) => void) | undefined,
): Promise<NonNullable<Scorecard['judge']>> {
  const documents = await loadDocuments(options.docsDir);
  const unsupported: { caseId: string; reason: string }[] = [];
  let judged = 0;
  for (const item of items) {
    const sources = [...new Set(item.result.citations.map((c) => c.title))].flatMap((title) => {
      const text = documents.get(title);
      return text ? [{ title, text }] : [];
    });
    try {
      const verdict = await judge(options, {
        question: item.question,
        answer: item.result.text,
        sources,
      });
      judged++;
      if (!verdict.supported) unsupported.push({ caseId: item.caseId, reason: verdict.reason });
    } catch (err) {
      // A judge that could not answer is not a verdict either way: say so, do not count it.
      log?.(`judge skipped ${item.caseId}: ${err instanceof Error ? err.message : 'failed'}`);
    }
  }
  return { model: options.model, judged, supported: judged - unsupported.length, unsupported };
}
