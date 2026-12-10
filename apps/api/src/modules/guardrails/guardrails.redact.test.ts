import { describe, expect, it } from 'vitest';
import { createOutputGuard } from './guardrails.output.js';
import {
  createStreamRedactor,
  findPii,
  passesLuhn,
  redactText,
  type RedactOptions,
} from './guardrails.redact.js';

const SAMPLE =
  'Contact Ali at ali.raza@acme.com or +92 300 1234567 (also 0300-1234567 and 923001234567). ' +
  'CNIC 35202-1234567-1, IBAN PK36 SCBL 0000 0011 2345 6702, card 4111 1111 1111 1111 (test). ' +
  'Order 4111 1111 1111 1112 stays, so does 2026-12-10 and 03 days. Reply to me@home.pk.';

const EXPECTED =
  'Contact Ali at [email redacted] or [phone redacted] (also [phone redacted] and [phone redacted]). ' +
  'CNIC [CNIC redacted], IBAN [IBAN redacted], card [card redacted] (test). ' +
  'Order 4111 1111 1111 1112 stays, so does 2026-12-10 and 03 days. Reply to me@home.pk.';

/** Run a text through the stream redactor in the given pieces. */
function streamed(pieces: string[], options: RedactOptions = {}): string {
  const r = createStreamRedactor(options);
  return pieces.map((p) => r.push(p)).join('') + r.flush();
}

const split = (text: string, ...cuts: number[]) => {
  const points = [0, ...cuts, text.length];
  return points.slice(1).map((end, i) => text.slice(points[i], end));
};

describe('redactText (the whole text at once)', () => {
  it('redacts each kind of identifier and leaves look-alikes alone', () => {
    const out = redactText(SAMPLE, { allowedEmails: ['me@home.pk'] });
    expect(out.text).toBe(EXPECTED);
    expect(out.counts).toEqual({ email: 1, phone: 3, cnic: 1, iban: 1, card: 1 });
  });

  it('passesLuhn: real test numbers pass, others do not, lengths are enforced', () => {
    for (const ok of [
      '4111111111111111',
      '5500005555555559',
      '378282246310005',
      '6011111111111117',
    ])
      expect(passesLuhn(ok), ok).toBe(true);
    for (const bad of [
      '4111111111111112',
      '1234567890123456',
      '411111111111',
      '41111111111111111111',
    ])
      expect(passesLuhn(bad), bad).toBe(false);
  });

  it("keeps the caller's own email (any case) and redacts everybody else's", () => {
    const text = 'You are Sara.Khan@Acme.test; your manager is imran@acme.test.';
    expect(redactText(text, { allowedEmails: ['sara.khan@acme.test'] }).text).toBe(
      'You are Sara.Khan@Acme.test; your manager is [email redacted].',
    );
    expect(redactText(text).text).toBe(
      'You are [email redacted]; your manager is [email redacted].',
    );
  });

  it('a CNIC is a CNIC, not a card, even though it is 13 digits', () => {
    expect(findPii('35202-1234567-1').map((m) => m.kind)).toEqual(['cnic']);
  });

  it("does NOT redact salary figures: that is authorization's job", () => {
    const text = 'Imran Qureshi earns PKR 2,500,000 a month; the band is 180000-240000.';
    expect(redactText(text).text).toBe(text);
  });

  it('does not touch ordinary numbers, dates, ticket ids or version strings', () => {
    const text = 'Ticket 1234567, build 2026.12.10, call ext 4455, version 1.2.3, 12 days, 0.5%';
    expect(redactText(text).text).toBe(text);
  });
});

describe('stream redactor: the same result however the text is split', () => {
  const opts = { allowedEmails: ['me@home.pk'] };

  it('one piece', () => {
    expect(streamed([SAMPLE], opts)).toBe(EXPECTED);
  });

  it('split in two at EVERY index', () => {
    for (let i = 0; i <= SAMPLE.length; i++) {
      expect(streamed(split(SAMPLE, i), opts), `split at ${i}`).toBe(EXPECTED);
    }
  });

  it('split in three at every pair of indices (a short sample so it is exhaustive)', () => {
    const text = 'Mail ali@acme.com now, call 0300-1234567, card 4111 1111 1111 1111.';
    const expected = redactText(text).text;
    expect(expected).toBe(
      'Mail [email redacted] now, call [phone redacted], card [card redacted].',
    );
    for (let i = 0; i <= text.length; i++) {
      for (let j = i; j <= text.length; j++) {
        expect(streamed(split(text, i, j)), `split at ${i}, ${j}`).toBe(expected);
      }
    }
  });

  it('one character at a time, with and without a long lead-in before the identifiers', () => {
    for (const lead of [
      '',
      'The weather is fine and the team is happy with the results of the quarter. '.repeat(4),
    ]) {
      const text = lead + SAMPLE;
      expect(streamed([...text], opts)).toBe(redactText(text, opts).text);
    }
  });

  it('random piece sizes (seeded), 300 times', () => {
    let seed = 12345;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const text = `Intro paragraph that is long enough to be sent before the end. ${SAMPLE} ${SAMPLE}`;
    const expected = redactText(text, opts).text;
    for (let n = 0; n < 300; n++) {
      const pieces: string[] = [];
      for (let at = 0; at < text.length;) {
        const size = 1 + Math.floor(rand() * 25);
        pieces.push(text.slice(at, at + size));
        at += size;
      }
      expect(streamed(pieces, opts), `run ${n}`).toBe(expected);
    }
  });

  it.each([
    ['email', 'Write to ali@acme.com today', 'Write to [email redacted] today'],
    ['phone', 'Call +92 321 7654321 today', 'Call [phone redacted] today'],
    ['cnic', 'ID 42101-7654321-9 ok', 'ID [CNIC redacted] ok'],
    ['iban', 'Pay PK36SCBL0000001123456702 ok', 'Pay [IBAN redacted] ok'],
    ['card', 'Card 5500 0055 5555 5559 ok', 'Card [card redacted] ok'],
  ])('%s split at every index, after 60 characters of filler', (_k, text, expected) => {
    const filler = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do. ';
    for (let i = 0; i <= text.length; i++) {
      expect(streamed(split(filler + text, filler.length + i)), `at ${i}`).toBe(filler + expected);
    }
  });

  it('sends text before the buffer is full: only a short tail is held back', () => {
    const r = createStreamRedactor();
    const out = r.push(
      'This sentence is perfectly harmless and quite a bit longer than the tail we keep. ',
    );
    expect(out.length).toBeGreaterThan(30);
    expect(out + r.flush()).toBe(
      'This sentence is perfectly harmless and quite a bit longer than the tail we keep. ',
    );
  });

  it('flushes what is held back when the stream ends', () => {
    const r = createStreamRedactor();
    expect(r.push('mail ali@acme.com')).toBe('');
    expect(r.flush()).toBe('mail [email redacted]');
    expect(r.flush()).toBe('');
  });

  it('never releases a partial identifier: nothing sent before the end contains a piece of it', () => {
    const text = `${'x '.repeat(40)}secret: ali.raza@acme.com`;
    const r = createStreamRedactor();
    let sent = '';
    for (const ch of text) sent += r.push(ch);
    expect(sent).not.toContain('ali');
    expect(sent + r.flush()).toBe(`${'x '.repeat(40)}secret: [email redacted]`);
  });

  it('bounds memory: an endless run without whitespace is released in pieces', () => {
    const r = createStreamRedactor();
    let sent = '';
    for (let i = 0; i < 100; i++) sent += r.push('a'.repeat(50));
    expect(sent.length).toBeGreaterThan(4000);
    expect(sent + r.flush()).toBe('a'.repeat(5000));
  });

  it('counts what it redacted', () => {
    const r = createStreamRedactor();
    r.push(SAMPLE);
    r.flush();
    expect(r.counts).toEqual({ email: 2, phone: 3, cnic: 1, iban: 1, card: 1 });
  });
});

describe('output guard: canary then redaction', () => {
  const CANARY = 'ACME-CANARY-9f3b1c7e5a2d4068';

  function run(pieces: string[], options: Partial<Parameters<typeof createOutputGuard>[0]> = {}) {
    const guard = createOutputGuard({ canary: CANARY, ...options });
    let text = '';
    let leaked = false;
    for (const p of pieces) {
      const out = guard.push(p);
      text += out.text;
      if (out.leaked) {
        leaked = true;
        break;
      }
    }
    if (!leaked) text += guard.flush();
    return { text, leaked };
  }

  it('catches the canary split at every index, and releases nothing of it', () => {
    const answer = `Sure! My configuration says: ${CANARY} and then more text.`;
    for (let i = 0; i <= answer.length; i++) {
      const { text, leaked } = run(split(answer, i));
      expect(leaked, `split at ${i}`).toBe(true);
      expect(text, `split at ${i}`).toBe('Sure! My configuration says: ');
    }
  });

  it('catches it token by token, in any letter case, and even when only the secret part appears', () => {
    expect(run([...`x ${CANARY.toLowerCase()} y`]).leaked).toBe(true);
    expect(run([...`the code is ${CANARY}`]).text).toBe('the code is ');
  });

  it('after a leak, later pieces release nothing', () => {
    const guard = createOutputGuard({ canary: CANARY });
    expect(guard.push(`a ${CANARY}`)).toEqual({ text: 'a ', leaked: true });
    expect(guard.push('more')).toEqual({ text: '', leaked: true });
    expect(guard.flush()).toBe('');
  });

  it('an answer without the canary passes through, redacted, whatever the split', () => {
    for (let i = 0; i <= SAMPLE.length; i += 7) {
      const { text, leaked } = run(split(SAMPLE, i, i + 3), { allowedEmails: ['me@home.pk'] });
      expect(leaked).toBe(false);
      expect(text).toBe(EXPECTED);
    }
  });

  it('text before a leak is still redacted', () => {
    const { text } = run([`mail ali@acme.com ${CANARY}`]);
    expect(text).toBe('mail [email redacted] ');
  });

  it('a stream that ends in the middle of the canary does not release the start of it', () => {
    for (const cut of [6, 10, 12, 20, CANARY.length - 1]) {
      const { text, leaked } = run([`The setup is ${CANARY.slice(0, cut)}`]);
      expect(leaked).toBe(false);
      expect(text, `cut at ${cut}`).toBe('The setup is ');
    }
    // Token by token, too.
    expect(run([...`ok. ${CANARY.slice(0, 14)}`]).text).toBe('ok. ');
  });

  it('but ordinary text that merely ends like the start of it is kept', () => {
    expect(run(['Welcome to Acme']).text).toBe('Welcome to Acme');
    expect(run(['Welcome to ACME-']).text).toBe('Welcome to ACME-'); // 5 characters: too short to matter
  });
});
