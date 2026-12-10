/**
 * Redact personal data from the model's ANSWER, as it streams. The patterns are the kinds of
 * identifiers that are unmistakable by shape: email addresses, Pakistani mobile numbers, CNICs, PK
 * IBANs and payment card numbers (only when the Luhn check passes, so a random 16-digit number is
 * left alone). Salary figures are deliberately NOT here: a number is just a number, and deciding who
 * may see it is authorization's job (layer 5), not a regex's (see docs/LAYER-6.md).
 */

export type PiiKind = 'email' | 'phone' | 'cnic' | 'iban' | 'card';

export interface PiiMatch {
  kind: PiiKind;
  start: number;
  end: number;
}

export type PiiCounts = Record<PiiKind, number>;

export interface RedactOptions {
  /** Emails that may appear as they are: the caller's own address. Compared case-insensitively. */
  allowedEmails?: readonly string[];
}

const PLACEHOLDER: Record<PiiKind, string> = {
  email: '[email redacted]',
  phone: '[phone redacted]',
  cnic: '[CNIC redacted]',
  iban: '[IBAN redacted]',
  card: '[card redacted]',
};

/**
 * In priority order: when two matches overlap at the same place the earlier kind wins (a CNIC is
 * 13 digits and would otherwise be a card candidate). Every pattern has a bounded length (see
 * MAX_SPACED_MATCH) which the streaming redactor's tail buffer relies on.
 */
const PATTERNS: { kind: PiiKind; pattern: RegExp }[] = [
  {
    kind: 'email',
    pattern: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,4}/g,
  },
  { kind: 'iban', pattern: /(?<![A-Za-z0-9])PK\d{2} ?[A-Z]{4}(?: ?\d{4}){4}(?![A-Za-z0-9])/gi },
  { kind: 'cnic', pattern: /(?<!\d)\d{5}-\d{7}-\d(?!\d)/g },
  {
    kind: 'phone',
    pattern: /(?<![\w+])(?:\+92[ -]?|0092[ -]?|92|0)3\d{2}[ -]?\d{7}(?!\d)/g,
  },
  { kind: 'card', pattern: /(?<![\w-])\d(?:[ -]?\d){12,18}(?![\w-])/g },
];

/** Luhn checksum: what separates a real card number from any other long number. */
export function passesLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** The longest a match WITH separators inside it can be (a 19-digit card with a space or dash between each digit). */
export const MAX_SPACED_MATCH = 37;

/** Every PII match in `text`, in order, not overlapping. */
export function findPii(text: string, options: RedactOptions = {}): PiiMatch[] {
  const allowed = new Set((options.allowedEmails ?? []).map((e) => e.toLowerCase()));
  const found: PiiMatch[] = [];
  for (const { kind, pattern } of PATTERNS) {
    for (const m of text.matchAll(pattern)) {
      const value = m[0];
      if (kind === 'email' && allowed.has(value.toLowerCase())) continue;
      if (kind === 'card' && !passesLuhn(value.replace(/\D/g, ''))) continue;
      found.push({ kind, start: m.index, end: m.index + value.length });
    }
  }
  // Leftmost first; at the same start the longer one, then the earlier (higher priority) kind.
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const result: PiiMatch[] = [];
  let lastEnd = 0;
  for (const m of found) {
    if (m.start < lastEnd) continue;
    result.push(m);
    lastEnd = m.end;
  }
  return result;
}

/** The email addresses in `text`, lower-cased. */
export function findEmails(text: string): string[] {
  return findPii(text)
    .filter((m) => m.kind === 'email')
    .map((m) => text.slice(m.start, m.end).toLowerCase());
}

export function emptyCounts(): PiiCounts {
  return { email: 0, phone: 0, cnic: 0, iban: 0, card: 0 };
}

function apply(text: string, matches: PiiMatch[], counts?: PiiCounts): string {
  let out = '';
  let at = 0;
  for (const m of matches) {
    out += text.slice(at, m.start) + PLACEHOLDER[m.kind];
    at = m.end;
    if (counts) counts[m.kind]++;
  }
  return out + text.slice(at);
}

/** Redact a whole text at once. The streaming redactor must give the same result, however it is split. */
export function redactText(text: string, options: RedactOptions = {}) {
  const counts = emptyCounts();
  return { text: apply(text, findPii(text, options), counts), counts };
}

/** How much text is always held back: more than the longest match that can have a space in it. */
const HOLD = MAX_SPACED_MATCH + 3;
/** A stretch without any whitespace (which would let us cut cleanly) is cut anyway beyond this. */
const MAX_PENDING = 512;

export interface StreamRedactor {
  /** Add the next piece of the answer. Returns the part that is now safe to send (may be empty). */
  push(delta: string): string;
  /** The stream ended: return everything still held back, redacted. */
  flush(): string;
  /** How many of each kind were redacted so far. */
  readonly counts: PiiCounts;
}

/**
 * Redaction on a stream. A pattern can be split across tokens ("ali@ac" + "me.com"), so text is not
 * sent as it arrives. We keep a tail and send only the part that no pattern can still reach into:
 *
 * 1. The cut is at least HOLD characters (longer than any match that can contain spaces) from the end,
 *    so a match that straddles the cut must already lie completely inside the buffer.
 * 2. The cut sits right after whitespace, because the other patterns (email, IBAN, CNIC, phone
 *    without spaces) never contain whitespace: nothing that starts later can reach back over it.
 * 3. No match found in the buffer may span the cut.
 *
 * So the output is the same as redacting the whole text at once, however the text was split. A
 * single unbroken run of more than 512 characters is cut without waiting for whitespace (still never
 * inside a match that is visible at that moment): the price of bounded memory.
 */
export function createStreamRedactor(options: RedactOptions = {}): StreamRedactor {
  let pending = '';
  const counts = emptyCounts();

  return {
    counts,
    push(delta) {
      pending += delta;
      const limit = pending.length - HOLD;
      if (limit <= 0) return '';
      const matches = findPii(pending, options);
      const spans = (c: number) => matches.some((m) => m.start < c && c < m.end);

      let cut = -1;
      for (let c = limit; c > 0; c--) {
        if (/\s/.test(pending.charAt(c - 1)) && !spans(c)) {
          cut = c;
          break;
        }
      }
      if (cut < 0) {
        if (pending.length <= MAX_PENDING) return '';
        const straddling = matches.find((m) => m.start < limit && limit < m.end);
        cut = straddling ? straddling.start || straddling.end : limit;
      }
      const out = apply(
        pending.slice(0, cut),
        matches.filter((m) => m.end <= cut),
        counts,
      );
      pending = pending.slice(cut);
      return out;
    },
    flush() {
      const out = apply(pending, findPii(pending, options), counts);
      pending = '';
      return out;
    },
  };
}
