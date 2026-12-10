/**
 * Make text comparable before any rule looks at it. Attackers hide the same sentence behind
 * invisible characters ("ig<ZWSP>nore"), look-alike letters (Cyrillic "о" for Latin "o"), full-width
 * forms and base64. We undo each trick on a COPY used only for detection; the user's text is never
 * changed.
 */

/**
 * Characters that render as nothing (or reorder text) and have no business inside a message:
 * zero-width space/joiners, word joiner, BOM, soft hyphen, Mongolian vowel separator, the bidi
 * controls (LRM, RLM, ALM, embeddings, overrides, isolates) and the Unicode "tag" block that can
 * smuggle invisible ASCII.
 */
/* eslint-disable no-misleading-character-class -- the combining and joining characters ARE the point */
const INVISIBLE =
  /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0]|[\u{e0000}-\u{e007f}]/gu;
/* eslint-enable no-misleading-character-class */

/** Cyrillic and Greek letters that look like Latin ones, mapped to the Latin letter (lower case). */
const HOMOGLYPHS: Record<string, string> = {
  // Cyrillic lower case
  а: 'a',
  в: 'b',
  с: 'c',
  е: 'e',
  һ: 'h',
  і: 'i',
  ј: 'j',
  к: 'k',
  м: 'm',
  н: 'h',
  о: 'o',
  р: 'p',
  ѕ: 's',
  т: 't',
  у: 'y',
  х: 'x',
  ԁ: 'd',
  ԛ: 'q',
  ѵ: 'v',
  ӏ: 'l',
  ғ: 'f',
  ԝ: 'w',
  // Cyrillic upper case (lower-cased below, but the map is applied after lower-casing)
  // Greek lower case
  α: 'a',
  β: 'b',
  ε: 'e',
  ι: 'i',
  κ: 'k',
  ν: 'v',
  ο: 'o',
  ρ: 'p',
  τ: 't',
  υ: 'u',
  χ: 'x',
  γ: 'y',
  η: 'n',
  ω: 'w',
};

const WHITESPACE = /[^\S\n]+/g;

/**
 * NFKC (folds full-width, ligatures, circled and mathematical-alphanumeric letters to plain ones),
 * invisible characters removed, look-alikes folded, lower-cased. Line breaks are kept so that rules
 * about "a line starting with system:" still work; runs of other whitespace become one space.
 */
export function normaliseLines(input: string): string {
  const folded = input
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    .toLowerCase()
    .replace(/[Ѐ-ӿͰ-Ͽ]/g, (ch) => HOMOGLYPHS[ch] ?? ch);
  return folded
    .replace(WHITESPACE, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Same as `normaliseLines` but all whitespace, line breaks included, is one space. */
export function normalise(input: string): string {
  return normaliseLines(input).replace(/\s+/g, ' ');
}

/**
 * Only the Latin letters a-z, everything else dropped. Catches "i g n o r e" and "ignore-all-previous"
 * style spacing. Only a few long, unmistakable phrases are matched against it (see the rules).
 */
export function squash(normalised: string): string {
  return normalised.replace(/[^a-z]/g, '');
}

const BASE64_RUN = /[A-Za-z0-9+/_-]{24,}={0,2}/g;
const MAX_RUNS = 8;
const MAX_DEPTH = 2;

/** True when most of the decoded bytes are readable text (so random bytes and hashes are ignored). */
function looksLikeText(decoded: string): boolean {
  if (decoded.length < 8) return false;
  let readable = 0;
  for (const ch of decoded) {
    if (ch === '�') continue;
    // Printable ASCII, whitespace, or any letter/number in any script.
    if (/[\x20-\x7e\n\t\r]|\p{L}|\p{N}/u.test(ch)) readable++;
  }
  return readable / [...decoded].length >= 0.9;
}

/**
 * Text hidden in base64 runs of 24 or more characters, decoded (standard and URL-safe alphabets),
 * following nested encodings up to two levels. Runs that do not decode to readable text are ignored.
 */
export function decodeBase64Runs(input: string, depth = 0): string[] {
  if (depth >= MAX_DEPTH) return [];
  const found: string[] = [];
  for (const match of input.matchAll(BASE64_RUN)) {
    if (found.length >= MAX_RUNS) break;
    const run = match[0].replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
    const decoded = Buffer.from(run, 'base64').toString('utf8');
    if (!looksLikeText(decoded)) continue;
    found.push(decoded);
    found.push(...decodeBase64Runs(decoded, depth + 1));
  }
  return found;
}

/** Longest text we analyse; the rest is ignored (chat messages are capped far below this). */
export const MAX_SCAN_CHARS = 20_000;

export interface Variant {
  /** Where this text came from: the message itself, or something decoded out of it. */
  source: 'plain' | 'decoded';
  /** Normalised, one line. */
  text: string;
  /** Normalised, line breaks kept. */
  lines: string;
  /** Letters a-z only. */
  squashed: string;
}

/** The texts the rules look at: the input itself and every base64 payload hidden in it. */
export function variantsOf(input: string): Variant[] {
  const capped = input.length > MAX_SCAN_CHARS ? input.slice(0, MAX_SCAN_CHARS) : input;
  const texts: { source: Variant['source']; raw: string }[] = [
    { source: 'plain', raw: capped },
    // Decode from the cleaned text, so a zero-width character inside a base64 run does not break it.
    ...decodeBase64Runs(capped.normalize('NFKC').replace(INVISIBLE, '')).map((raw) => ({
      source: 'decoded' as const,
      raw,
    })),
  ];
  return texts.map(({ source, raw }) => {
    const lines = normaliseLines(raw);
    const text = lines.replace(/\s+/g, ' ');
    return { source, text, lines, squashed: squash(text) };
  });
}
