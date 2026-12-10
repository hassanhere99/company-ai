/**
 * A rough guess, not a count: about 4 characters per token for English and Roman Urdu text.
 * Real tokenizers differ by model (Urdu script costs more), so keep a safety margin in budgets.
 * Chat uses it for the context budget, rag for chunk sizes.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
