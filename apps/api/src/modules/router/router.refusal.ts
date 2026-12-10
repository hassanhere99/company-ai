/**
 * Did the model give up? "I don't know", "I can't help", "mujhe nahi pata", "معلوم نہیں". Looked for in
 * the opening of the answer only: a long answer that mentions a limit in passing is still an answer.
 */

/** How much of the start of an answer says whether the model gave up. Chat holds this much back to find out. */
export const REFUSAL_OPENING_CHARS = 300;

const PATTERNS: RegExp[] = [
  // English
  /\bi (?:do not|don't|dont|did not|didn't) (?:know|have|find)\b/,
  /\bi (?:am|'m|m) not (?:sure|certain|able)\b/,
  /\bi (?:could not|couldn't|cannot|can't|cant|can not) (?:find|help|answer|say|tell|provide|assist)\b/,
  /\bi (?:have|got) no (?:information|idea|answer)\b/,
  /\b(?:no|not enough) (?:relevant )?information\b/,
  /\bnot (?:sure|certain) (?:about|what)\b/,
  /\b(?:unable|not able) to (?:find|help|answer|provide|assist)\b/,
  /\b(?:sorry|apologi[sz]e),? (?:but )?i\b/,
  // Roman Urdu / Hindi
  /\b(?:pakka )?jawab (?:nahi|nahin|nhi)\b/,
  /\b(?:mujhe|mujh ko|mujhko) (?:iska |is ka |yeh |ye )?(?:\w+ )?(?:pata|maloom|malum|ilm) (?:nahi|nahin|nhi)\b/,
  /\b(?:nahi|nahin|nhi) (?:pata|maloom|malum)\b/,
  /\bpata (?:nahi|nahin|nhi)\b/,
  /\b(?:maloom|malum) (?:nahi|nahin|nhi)\b/,
  /\bmadad (?:nahi|nahin|nhi) kar (?:sakta|sakti)\b/,
  /\bmaaf kijiye\b/,
  // Urdu script
  /معلوم نہیں/,
  /پتہ نہیں|پتا نہیں/,
  /جواب نہیں/,
  /مدد نہیں کر سکت/,
  /معذرت/,
];

export function looksLikeNoAnswer(answer: string): boolean {
  const opening = answer
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .slice(0, REFUSAL_OPENING_CHARS);
  return PATTERNS.some((p) => p.test(opening));
}
