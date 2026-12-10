export const MAX_NAME_LENGTH = 100;
const ELLIPSIS = '…';

// Whitespace-like controls become a space so words do not run together.
const BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]/g;
// Every other control character, plus characters that hide or reorder text: zero-width space and
// joiner marks around words, BOM, bidi overrides and isolates. (ZWNJ U+200C and ZWJ U+200D stay:
// Urdu and Persian need them.) Braces would let a name open or close a `{{template variable}}`.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const REMOVED = /[\u0000-\u001f\u007f-\u009f\u200b\u2060\u202a-\u202e\u2066-\u2069\ufeff{}]/g;

/**
 * The display name from a token, made safe to put in the system prompt. This is the trust boundary:
 * the identity provider (or whoever edits a profile in it) controls this string, and the prompt
 * renderer refuses multi-line, long or brace-containing values. So repair it here rather than let a
 * hostile name break every chat turn:
 * line breaks and tabs become spaces, other control characters and braces are removed, runs of
 * whitespace collapse, the result is trimmed and cut to 100 characters with an ellipsis.
 * Returns undefined if nothing is left. This does not make a name "safe" in the semantic sense (a
 * short sentence can still be an instruction); it guarantees shape and size, and the prompt says the
 * name is data.
 */
export function normaliseDisplayName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw
    .normalize('NFC')
    .replace(BREAKS, ' ')
    .replace(REMOVED, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned === '') return undefined;
  // `length` counts UTF-16 units, which is what the prompt renderer checks.
  if (cleaned.length <= MAX_NAME_LENGTH) return cleaned;
  let kept = '';
  for (const char of cleaned) {
    if (kept.length + char.length > MAX_NAME_LENGTH - ELLIPSIS.length) break;
    kept += char;
  }
  return `${kept.trimEnd()}${ELLIPSIS}`;
}
