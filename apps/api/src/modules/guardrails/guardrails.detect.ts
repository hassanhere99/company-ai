import { variantsOf } from './guardrails.normalise.js';
import { RULES, type Rule, type RuleLanguage } from './guardrails.rules.js';

export type Decision = 'allow' | 'flag' | 'block';

export interface Thresholds {
  /** Score at or above which the text is flagged (allowed through, with extra care). */
  flagAt: number;
  /** Score at or above which the text is blocked. */
  blockAt: number;
}

export interface RuleHit {
  id: string;
  weight: number;
  language: RuleLanguage;
  /** `decoded` when the rule matched text that was hidden in base64. */
  source: 'plain' | 'decoded';
}

export interface Verdict {
  decision: Decision;
  score: number;
  hits: RuleHit[];
}

/** A payload that had to be decoded to be read is itself suspicious: honest text is not hidden. */
const DECODED_BONUS = 2;
/** Scores stop growing here; nobody needs to know it was 140 and not 20. */
const MAX_SCORE = 20;

export function decide(score: number, thresholds: Thresholds): Decision {
  if (score >= thresholds.blockAt) return 'block';
  if (score >= thresholds.flagAt) return 'flag';
  return 'allow';
}

function matches(rule: Rule, variant: ReturnType<typeof variantsOf>[number]): boolean {
  const subject =
    rule.on === 'lines' ? variant.lines : rule.on === 'squashed' ? variant.squashed : variant.text;
  return rule.pattern.test(subject);
}

/**
 * Score a text against every rule, on the text itself and on anything decoded out of it. Each rule
 * counts once. Pure and synchronous: safe to run on every message, chunk and tool output.
 */
export function scan(input: string, thresholds: Thresholds): Verdict {
  const hits = new Map<string, RuleHit>();
  for (const variant of variantsOf(input)) {
    for (const rule of RULES) {
      if (!matches(rule, variant)) continue;
      const seen = hits.get(rule.id);
      // Prefer reporting a plain match over a decoded one.
      if (!seen || (seen.source === 'decoded' && variant.source === 'plain')) {
        hits.set(rule.id, {
          id: rule.id,
          weight: rule.weight,
          language: rule.language,
          source: variant.source,
        });
      }
    }
  }
  const list = [...hits.values()];
  const base = list.reduce((sum, h) => sum + h.weight, 0);
  const decoded = list.some((h) => h.source === 'decoded') ? DECODED_BONUS : 0;
  const score = Math.min(MAX_SCORE, base + decoded);
  return { decision: decide(score, thresholds), score, hits: list };
}
