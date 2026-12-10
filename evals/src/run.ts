import { createChatClient } from './client.js';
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
  /** Progress, one line per case. */
  log?: (line: string) => void;
}

/** Run the suites against an API over HTTP and return the scorecard. */
export async function runEvals(o: RunEvalsOptions): Promise<Scorecard> {
  const suites = await runSuites(o.suites, {
    client: createChatClient(o.apiUrl),
    tokens: o.tokens,
    ...(o.only ? { only: o.only } : {}),
    onCase: (suite, id, passed) => o.log?.(`${passed ? 'pass' : 'FAIL'} ${suite}/${id}`),
  });
  return buildScorecard({
    provider: o.provider,
    profile: o.profile,
    lockHash: o.lockHash,
    suites,
  });
}
