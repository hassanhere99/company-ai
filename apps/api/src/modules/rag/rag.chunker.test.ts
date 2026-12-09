import { describe, expect, it } from 'vitest';
import { estimateTokens } from '../../core/tokens.js';
import { chunkMarkdown } from './rag.chunker.js';

const opts = { title: 'Acme Doc', maxTokens: 120, overlap: 0.15 };

/** A paragraph of `n` numbered sentences of about 10 tokens each. */
const prose = (label: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${label} sentence number ${i + 1} is here.`).join(' ');

const table = (rows: number) =>
  [
    '| Leave type | Days |',
    '| --- | --- |',
    ...Array.from({ length: rows }, (_, i) => `| Type ${i + 1} with a long label | ${i + 1} |`),
  ].join('\n');

describe('chunkMarkdown: headings', () => {
  const md = [
    '# Leave Policy',
    'Intro text.',
    '## Sick leave',
    'You get 10 sick days.',
    '### Medical certificate',
    'Needed after 2 days.',
    '## Annual leave',
    'You get 20 annual days.',
  ].join('\n\n');

  it('splits on headings and prefixes every chunk with its heading path', () => {
    const chunks = chunkMarkdown(md, opts);
    expect(chunks.map((c) => c.headingPath)).toEqual([
      'Leave Policy',
      'Leave Policy > Sick leave',
      'Leave Policy > Sick leave > Medical certificate',
      'Leave Policy > Annual leave',
    ]);
    for (const c of chunks) expect(c.content.startsWith(`${c.headingPath}\n\n`)).toBe(true);
    expect(chunks[1]?.content).toBe('Leave Policy > Sick leave\n\nYou get 10 sick days.');
  });

  it('numbers chunks from 0 in document order', () => {
    expect(chunkMarkdown(md, opts).map((c) => c.ord)).toEqual([0, 1, 2, 3]);
  });

  it('starts paths with the title when the document does not open with an h1', () => {
    const chunks = chunkMarkdown('Some text.\n\n## Part A\n\nA text.', opts);
    expect(chunks.map((c) => c.headingPath)).toEqual(['Acme Doc', 'Acme Doc > Part A']);
  });

  it('skips a heading that has no text of its own (its children carry the path)', () => {
    const chunks = chunkMarkdown('# Top\n\n## Child\n\nBody.', opts);
    expect(chunks.map((c) => c.headingPath)).toEqual(['Top > Child']);
  });

  it('does not mistake "#" inside a code block for a heading', () => {
    const chunks = chunkMarkdown('# Top\n\n```bash\n# a comment\nls\n```', opts);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.content).toContain('# a comment');
  });

  it('returns nothing for an empty body', () => {
    expect(chunkMarkdown('', opts)).toEqual([]);
  });
});

describe('chunkMarkdown: size and overlap', () => {
  it('packs paragraphs up to the limit and stays within it', () => {
    const body = `# T\n\n${Array.from({ length: 12 }, (_, i) => prose(`P${i}`, 3)).join('\n\n')}`;
    const chunks = chunkMarkdown(body, opts);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(c.tokens).toBeLessThanOrEqual(opts.maxTokens);
    expect(chunks.every((c) => c.tokens === estimateTokens(c.content))).toBe(true);
  });

  it('repeats the end of one chunk at the start of the next one in the same section', () => {
    const paragraphs = Array.from(
      { length: 24 },
      (_, i) => `Paragraph ${i} has one short sentence.`,
    );
    const chunks = chunkMarkdown(`# T\n\n${paragraphs.join('\n\n')}`, opts);
    expect(chunks.length).toBeGreaterThan(2);
    for (let i = 1; i < chunks.length; i++) {
      const prev = chunks[i - 1]?.content ?? '';
      const lastParagraph = prev.split('\n\n').at(-1) ?? '';
      expect(chunks[i]?.content).toContain(lastParagraph);
    }
  });

  it('keeps the overlap within about 15% of the chunk size', () => {
    const body = `# T\n\n${Array.from({ length: 30 }, (_, i) => `Para ${i} ${prose('Q', 1)}`).join('\n\n')}`;
    const chunks = chunkMarkdown(body, opts);
    const budget = Math.floor(opts.maxTokens * opts.overlap);
    for (let i = 1; i < chunks.length; i++) {
      const prevParagraphs = (chunks[i - 1]?.content ?? '').split('\n\n').slice(1);
      const carried = prevParagraphs.filter((p) => (chunks[i]?.content ?? '').includes(p));
      const carriedTokens = carried.reduce((n, p) => n + estimateTokens(p) + 1, 0);
      expect(carriedTokens).toBeLessThanOrEqual(budget);
      expect(carried.length).toBeGreaterThan(0);
    }
  });

  it('does not overlap across sections', () => {
    const chunks = chunkMarkdown('# T\n\n## A\n\nAlpha text.\n\n## B\n\nBeta text.', opts);
    expect(chunks[1]?.content).not.toContain('Alpha');
  });

  it('overlaps with no overlap when asked for none', () => {
    const body = `# T\n\n${Array.from({ length: 10 }, (_, i) => `Paragraph ${i} ${prose('W', 2)}`).join('\n\n')}`;
    const chunks = chunkMarkdown(body, { ...opts, overlap: 0 });
    const all = chunks.flatMap((c) => c.content.split('\n\n').slice(1));
    expect(new Set(all).size).toBe(all.length);
  });

  it('splits one huge paragraph at sentence boundaries', () => {
    const chunks = chunkMarkdown(`# T\n\n${prose('Big', 60)}`, opts);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) {
      expect(c.tokens).toBeLessThanOrEqual(opts.maxTokens);
      expect(c.content.trimEnd().endsWith('.')).toBe(true); // never cut mid-sentence
    }
  });

  it('carries the last sentence of a split paragraph into the next chunk', () => {
    const chunks = chunkMarkdown(`# T\n\n${prose('Big', 60)}`, opts);
    for (let i = 1; i < chunks.length; i++) {
      const lastSentence = (chunks[i - 1]?.content ?? '').match(/[^.]+\.$/)?.[0]?.trim() ?? '';
      expect(chunks[i]?.content).toContain(lastSentence);
    }
  });

  it('cuts between words as a last resort for a sentence with no punctuation', () => {
    const chunks = chunkMarkdown(`# T\n\n${'word '.repeat(300)}`, opts);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(c.tokens).toBeLessThanOrEqual(opts.maxTokens);
  });
});

describe('chunkMarkdown: tables', () => {
  it('keeps a small table whole, in one chunk, with its text before it', () => {
    const chunks = chunkMarkdown(`# Leave\n\nEntitlements:\n\n${table(4)}`, opts);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.content).toContain(table(4));
  });

  it('never splits inside a row, and repeats the header in every part of a big table', () => {
    const big = table(40);
    const chunks = chunkMarkdown(`# Leave\n\n${big}`, opts);
    expect(chunks.length).toBeGreaterThan(2);

    const header = '| Leave type | Days |\n| --- | --- |';
    const rowsSeen: string[] = [];
    for (const c of chunks) {
      const body = c.content.slice(c.headingPath.length + 2);
      expect(body.startsWith(header)).toBe(true);
      for (const line of body.split('\n').slice(2)) {
        expect(line).toMatch(/^\| Type \d+ with a long label \| \d+ \|$/); // a whole row
        rowsSeen.push(line);
      }
    }
    // Every row appears exactly once: tables are not carried as overlap.
    expect(rowsSeen).toEqual(big.split('\n').slice(2));
  });

  it('does not carry a table into the next chunk as overlap', () => {
    const chunks = chunkMarkdown(`# T\n\n${table(3)}\n\n${prose('After', 12)}`, {
      ...opts,
      overlap: 0.5,
    });
    const withTable = chunks.filter((c) => c.content.includes('| Type 1'));
    expect(withTable).toHaveLength(1);
  });
});

describe('chunkMarkdown: code blocks', () => {
  const code = [
    '```bash',
    'ip addr show acme-vpn',
    '',
    '# blank line above stays inside',
    '```',
  ].join('\n');

  it('keeps a code block, blank lines included, in one piece', () => {
    const chunks = chunkMarkdown(`# T\n\nRun this:\n\n${code}\n\nThen retry.`, opts);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.content).toContain(code);
  });

  it('keeps a code block whole even when it is bigger than the limit', () => {
    const lines = Array.from({ length: 60 }, (_, i) => `echo line ${i}`);
    const big = ['```sh', ...lines, '```'].join('\n');
    const chunks = chunkMarkdown(
      `# T\n\n${prose('Before', 3)}\n\n${big}\n\n${prose('After', 3)}`,
      opts,
    );
    const holding = chunks.filter((c) => c.content.includes('echo line'));
    expect(holding).toHaveLength(1);
    expect(holding[0]?.content).toContain(big);
  });

  it('supports ~~~ fences and longer fences', () => {
    const chunks = chunkMarkdown('# T\n\n~~~\n# not a heading\n~~~\n\n````\n```\n````', opts);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.content).toContain('# not a heading');
  });
});

describe('chunkMarkdown: lists', () => {
  it('splits a long list between items, not inside one', () => {
    const items = Array.from({ length: 30 }, (_, i) => `- Item ${i + 1} explains one more rule.`);
    const chunks = chunkMarkdown(`# T\n\n${items.join('\n')}`, { ...opts, overlap: 0 });
    expect(chunks.length).toBeGreaterThan(1);
    const seen = chunks.flatMap((c) => c.content.split('\n').filter((l) => l.startsWith('- ')));
    expect(seen).toEqual(items);
  });

  it('treats a wrapped list item as one item', () => {
    const chunks = chunkMarkdown('# T\n\n1. First step\n   continues here\n2. Second step', opts);
    expect(chunks[0]?.content).toContain('1. First step\n   continues here\n2. Second step');
  });
});
