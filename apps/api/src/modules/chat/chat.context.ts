import { estimateTokens } from '../../core/tokens.js';
import type { Msg } from '../llm/index.js';
import { formatContextBlock, type MarkChunk, type RetrievedChunk } from '../rag/index.js';

export interface FitInput {
  /** Always sent. */
  system: string;
  /** Earlier messages, oldest first. Does not include `current`. */
  history: Msg[];
  /** The message being answered. Always sent, even if it alone is over budget. */
  current: string;
  /** Estimated tokens allowed for system + history + current. */
  budgetTokens: number;
}

export interface FitResult {
  /** `system`, the newest history messages that fit (in order), then `current`. */
  messages: Msg[];
  /** How many history messages were dropped from the old end. */
  droppedMessages: number;
  estimatedTokens: number;
  /** True when system + current alone exceed the budget: nothing else can be done about it. */
  overBudget: boolean;
}

/**
 * Keep the system prompt, the current message, and as many of the newest history messages as fit.
 * Whole messages only, oldest dropped first. It stops at the first message that does not fit
 * instead of skipping it, so the kept history is always one unbroken recent stretch.
 */
export function fitToBudget({ system, history, current, budgetTokens }: FitInput): FitResult {
  const fixed = estimateTokens(system) + estimateTokens(current);
  let used = fixed;
  let keepFrom = history.length; // index of the oldest kept message

  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    const calls = message?.toolCalls ? JSON.stringify(message.toolCalls) : '';
    const cost = estimateTokens(`${message?.content ?? ''}${calls}`);
    if (used + cost > budgetTokens) break;
    used += cost;
    keepFrom = i;
  }

  // A tool result whose request was cut off is meaningless to the model (and some providers reject it).
  while (history[keepFrom]?.role === 'tool') keepFrom++;

  return {
    messages: [
      { role: 'system', content: system },
      ...history.slice(keepFrom),
      { role: 'user', content: current },
    ],
    droppedMessages: keepFrom,
    estimatedTokens: used,
    overBudget: fixed > budgetTokens,
  };
}

export interface PromptInput {
  system: string;
  history: Msg[];
  /** What the user typed. */
  question: string;
  /** Retrieved chunks. Order does not matter; the best scoring are kept. */
  chunks: RetrievedChunk[];
  budgetTokens: number;
  /** Wraps each chunk's text, e.g. in per-request data markers (layer 6). */
  markChunk?: MarkChunk;
}

export interface PromptResult extends FitResult {
  /** The chunks that made it into the prompt, best first. `[n]` in the answer means `kept[n - 1]`. */
  kept: RetrievedChunk[];
  droppedChunks: number;
}

/**
 * Like `fitToBudget`, but the current message carries a context block of retrieved chunks.
 * When the whole thing is over budget the lowest-scoring chunks go first, then the oldest history.
 * The best chunk is protected from history trimming: an answer without the document that matched
 * is worse than an answer without a few old messages.
 */
export function buildPrompt({
  system,
  history,
  question,
  chunks,
  budgetTokens,
  markChunk,
}: PromptInput): PromptResult {
  const ranked = [...chunks].sort((a, b) => b.score - a.score);
  const kept = [...ranked];
  const current = () => `${formatContextBlock(kept, markChunk)}\n\nQuestion: ${question}`;
  const historyTokens = history.reduce((sum, m) => sum + estimateTokens(m.content), 0);

  while (
    kept.length > 1 &&
    estimateTokens(system) + estimateTokens(current()) + historyTokens > budgetTokens
  ) {
    kept.pop();
  }
  const fitted = fitToBudget({ system, history, current: current(), budgetTokens });
  return { ...fitted, kept, droppedChunks: ranked.length - kept.length };
}
