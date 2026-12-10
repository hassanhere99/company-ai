import { asksForRecords, speaksAboutSelf, wantsAction } from './router.intent.js';
import { isSmalltalk } from './router.smalltalk.js';
import type { RouteDecision, RouteSignals, RouterConfig } from './router.types.js';

/**
 * Pick the model for this turn. A pure function of explicit signals: no I/O, no clock, no model, so
 * every decision can be reproduced from the logged `reason` and tested as a table.
 *
 * The rules, first match wins:
 *  1. Small talk: small, and no tools shown to it (a greeting never needs them).
 *  2. A tool is likely needed (an action verb and write tools exist, or the user speaks about
 *     themselves or asks for pay or balances and any tool exists): big. Small models call tools badly
 *     (layer 4's finding), and this is the rule that now says so in one place: whenever tools are
 *     shown, the model is big.
 *  3. A long conversation or a long message: big.
 *  4. No document matched: small if there are no tools to try, otherwise big (what the documents do
 *     not hold, a tool may: "CEO ki salary kitni hai").
 *  5. One to `maxChunksForSmall` chunks and the best one is strong: small.
 *  6. Otherwise (weak matches, or an answer to assemble from many chunks): big.
 */
export function route(signals: RouteSignals, config: RouterConfig): RouteDecision {
  const { message, historyMessages, retrieval, tools } = signals;

  if (isSmalltalk(message)) return { model: 'small', reason: 'smalltalk' };

  if (wantsAction(message) && tools.write > 0) return { model: 'big', reason: 'write_tool_likely' };
  if ((speaksAboutSelf(message) || asksForRecords(message)) && tools.read + tools.write > 0) {
    return { model: 'big', reason: 'read_tool_likely' };
  }

  if (historyMessages >= config.longConversationMessages) {
    return { model: 'big', reason: 'long_conversation' };
  }
  if (message.length > config.longMessageChars) return { model: 'big', reason: 'long_message' };

  if (retrieval.relevantChunks === 0) {
    return tools.read + tools.write > 0
      ? { model: 'big', reason: 'no_context_tools_available' }
      : { model: 'small', reason: 'no_context' };
  }
  if (retrieval.relevantChunks > config.maxChunksForSmall) {
    return { model: 'big', reason: 'many_chunks' };
  }
  if (retrieval.topScore >= config.strongScore) return { model: 'small', reason: 'strong_context' };
  return { model: 'big', reason: 'weak_context' };
}

/** A write action a human approved: the loop resumes, and a turn that uses tools runs on the big model. */
export function routeResumedToolTurn(): RouteDecision {
  return { model: 'big', reason: 'tool_turn_resumed' };
}

/** Is the best chunk strong enough that "I don't know" from the small model means it failed? */
export function hasStrongContext(
  retrieval: RouteSignals['retrieval'],
  config: Pick<RouterConfig, 'strongScore'>,
): boolean {
  return retrieval.relevantChunks > 0 && retrieval.topScore >= config.strongScore;
}
