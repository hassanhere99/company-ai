import type { Msg } from '../llm/index.js';

/**
 * A rough guess, not a count: about 4 characters per token for English and Roman Urdu text.
 * Real tokenizers differ by model (Urdu script costs more), so keep a safety margin in the budget.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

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
    const cost = estimateTokens(history[i]?.content ?? '');
    if (used + cost > budgetTokens) break;
    used += cost;
    keepFrom = i;
  }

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
