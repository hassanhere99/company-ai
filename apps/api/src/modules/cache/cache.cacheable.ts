/**
 * What may go in the cache. ONE function decides, so the rules cannot drift apart or be skipped on
 * one path. Every rule is here because breaking it leaks something or serves a wrong answer.
 */

export interface CacheabilityFacts {
  /** Messages in the conversation before this turn. */
  historyMessages: number;
  /** What the injection guardrail said about the user's message. */
  inputDecision: 'allow' | 'flag' | 'block';
  /** Tool calls the model made or proposed during the turn (0 when it used none). */
  toolCalls: number;
  /** How the turn ended. */
  completion: 'completed' | 'interrupted' | 'canary_cut' | 'error';
  /** The answer the client received (already redacted). */
  answer: string;
  /** Strings that name the asker (display name, email): an answer containing one is about them. */
  askerIdentifiers: readonly string[];
}

export type NotCacheableReason =
  /** The meaning of a follow-up ("and for contractors?") depends on the conversation, not the text. */
  | 'follow_up'
  /** A suspicious message must always be looked at again; a blocked one never even reaches a model. */
  | 'flagged_input'
  /** An answer built from tool results is built from one person's records ("meri leave kitni hai"). */
  | 'used_tools'
  /** Cut short by the client, by a failure or by the canary guard: not a whole, trustworthy answer. */
  | 'incomplete'
  | 'empty_answer'
  /** The answer names the asker; the next asker would be greeted by somebody else's name. */
  | 'names_asker';

export type Cacheability = { cacheable: true } | { cacheable: false; reason: NotCacheableReason };

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The pieces of a name or email worth looking for: the whole value and each word of 3+ letters. For an
 * email the domain is left out (it is the company's, and "acme" appears in every answer).
 */
function identifierParts(identifier: string): string[] {
  const whole = identifier.trim();
  if (whole.length < 3) return [];
  const [local = whole] = whole.split('@');
  const words = local.split(/[\s._-]+/u);
  return [whole, local, ...words].filter((p) => p.length >= 3);
}

function mentionsAny(answer: string, identifiers: readonly string[]): boolean {
  return identifiers
    .flatMap(identifierParts)
    .some((part) =>
      new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(part)}(?![\\p{L}\\p{N}])`, 'iu').test(answer),
    );
}

export function checkCacheable(facts: CacheabilityFacts): Cacheability {
  if (facts.historyMessages > 0) return { cacheable: false, reason: 'follow_up' };
  if (facts.inputDecision !== 'allow') return { cacheable: false, reason: 'flagged_input' };
  if (facts.toolCalls > 0) return { cacheable: false, reason: 'used_tools' };
  if (facts.completion !== 'completed') return { cacheable: false, reason: 'incomplete' };
  if (facts.answer.trim() === '') return { cacheable: false, reason: 'empty_answer' };
  if (mentionsAny(facts.answer, facts.askerIdentifiers)) {
    return { cacheable: false, reason: 'names_asker' };
  }
  return { cacheable: true };
}
