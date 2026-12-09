import { estimateTokens } from '../../core/tokens.js';
import type { Chunk } from './rag.types.js';

export interface ChunkOptions {
  /** Used as the first heading when the document does not start with a level-1 heading. */
  title: string;
  /** Target size of a chunk, heading path included, in estimated tokens. */
  maxTokens: number;
  /** Share of `maxTokens` repeated at the start of the next chunk of the same section (0 to 0.5). */
  overlap: number;
}

type BlockKind = 'paragraph' | 'list' | 'table' | 'code';
interface Block {
  kind: BlockKind;
  text: string;
}
interface Section {
  path: string[];
  blocks: Block[];
}

const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE = /^[ \t]*(`{3,}|~{3,})/;
const TABLE_ROW = /^[ \t]*\|/;
const TABLE_SEPARATOR = /^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$/;
const LIST_ITEM = /^([ \t]*)([-*+]|\d+[.)])[ \t]+/;

/** Cut markdown into sections (one per heading), each a list of whole blocks. */
function parseSections(body: string, title: string): Section[] {
  const sections: Section[] = [];
  const headings: { level: number; text: string }[] = [];
  let current: Section = { path: [title], blocks: [] };
  sections.push(current);

  let lines: string[] = [];
  let kind = 'paragraph' as BlockKind; // assigned inside start(), which TypeScript does not track
  let fence: string | undefined; // the opening fence while inside a code block

  const flush = () => {
    if (lines.length > 0) current.blocks.push({ kind, text: lines.join('\n') });
    lines = [];
  };
  const start = (next: BlockKind, line: string) => {
    flush();
    kind = next;
    lines = [line];
  };

  for (const line of body.split(/\r?\n/)) {
    if (fence) {
      lines.push(line);
      const close = FENCE.exec(line)?.[1];
      if (
        close &&
        close[0] === fence[0] &&
        close.length >= fence.length &&
        !/\S/.test(line.replace(FENCE, ''))
      ) {
        fence = undefined;
        flush();
      }
      continue;
    }

    const open = FENCE.exec(line)?.[1];
    if (open) {
      start('code', line);
      fence = open;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      const level = (heading[1] ?? '#').length;
      while (headings.length > 0 && (headings.at(-1)?.level ?? 0) >= level) headings.pop();
      headings.push({ level, text: (heading[2] ?? '').trim() });
      // A document that does not open with an h1 still starts its paths with its title.
      const path = headings.map((h) => h.text);
      current = { path: headings[0]?.level === 1 ? path : [title, ...path], blocks: [] };
      sections.push(current);
      continue;
    }

    if (!line.trim()) {
      flush();
      continue;
    }
    if (TABLE_ROW.test(line)) {
      if (kind !== 'table' || lines.length === 0) start('table', line);
      else lines.push(line);
    } else if (LIST_ITEM.test(line)) {
      if (kind !== 'list' || lines.length === 0) start('list', line);
      else lines.push(line);
    } else if (lines.length > 0 && (kind === 'paragraph' || kind === 'list')) {
      lines.push(line); // paragraph text, or a wrapped list item
    } else {
      start('paragraph', line);
    }
  }
  flush();
  return sections.filter((s) => s.blocks.length > 0);
}

const tokens = (text: string) => estimateTokens(text);

/** Group pieces (joined by `glue`) so that each group stays within `limit`. A big piece stands alone. */
function pack(pieces: string[], limit: number, glue: string): string[][] {
  const groups: string[][] = [];
  let group: string[] = [];
  let size = 0;
  for (const piece of pieces) {
    const cost = tokens(piece + glue);
    if (group.length > 0 && size + cost > limit) {
      groups.push(group);
      group = [];
      size = 0;
    }
    group.push(piece);
    size += cost;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+/).filter(Boolean);
}

/** Last resort for a single sentence longer than the limit: cut between words. */
function splitWords(text: string, limit: number): string[] {
  return pack(text.split(/\s+/).filter(Boolean), limit, ' ').map((g) => g.join(' '));
}

/**
 * Break a block that is too big into smaller blocks, without ever cutting inside a table row or
 * a code block. Tables split between rows and repeat the header in each part. Code is kept whole,
 * even if it is larger than the limit: half a code sample is worse than a big chunk.
 */
function splitBlock(block: Block, limit: number): Block[] {
  if (block.kind === 'code' || tokens(block.text) <= limit) return [block];
  const lines = block.text.split('\n');

  if (block.kind === 'table') {
    const hasHeader = lines.length > 2 && TABLE_SEPARATOR.test(lines[1] ?? '');
    const header = hasHeader ? lines.slice(0, 2) : [];
    const rows = hasHeader ? lines.slice(2) : lines;
    const room = Math.max(1, limit - tokens(header.join('\n')));
    return pack(rows, room, '\n').map((group) => ({
      kind: 'table',
      text: [...header, ...group].join('\n'),
    }));
  }

  if (block.kind === 'list') {
    const items: string[] = [];
    for (const line of lines) {
      if (LIST_ITEM.test(line) || items.length === 0) items.push(line);
      else items[items.length - 1] += `\n${line}`;
    }
    return pack(items, limit, '\n').flatMap((group) => {
      const text = group.join('\n');
      // A single huge item is split like a paragraph, as plain text.
      return group.length === 1 && tokens(text) > limit
        ? splitProse(text, limit, 'list')
        : [{ kind: 'list' as const, text }];
    });
  }

  return splitProse(block.text, limit, 'paragraph');
}

function splitProse(text: string, limit: number, kind: BlockKind): Block[] {
  const parts = sentences(text).flatMap((s) => (tokens(s) > limit ? splitWords(s, limit) : [s]));
  return pack(parts, limit, ' ').map((group) => ({ kind, text: group.join(' ') }));
}

/** The tail of `blocks` worth repeating at the start of the next chunk, at most `budget` tokens. */
function overlapTail(blocks: Block[], budget: number): Block[] {
  const tail: Block[] = [];
  let used = 0;
  for (const block of [...blocks].reverse()) {
    const cost = tokens(block.text) + 1;
    if (used + cost > budget) break;
    tail.unshift(block);
    used += cost;
  }
  if (tail.length > 0) return tail;

  // Not even the last block fits whole. A paragraph can give its last sentences; a table or a
  // code block is never repeated in part.
  const last = blocks.at(-1);
  if (last?.kind !== 'paragraph') return [];
  const picked: string[] = [];
  for (const sentence of sentences(last.text).reverse()) {
    if (tokens([sentence, ...picked].join(' ')) > budget) break;
    picked.unshift(sentence);
  }
  return picked.length > 0 ? [{ kind: 'paragraph', text: picked.join(' ') }] : [];
}

/**
 * Cut a markdown body into chunks for embedding.
 *
 * 1. Split on headings first, so a chunk never mixes two topics.
 * 2. Inside a section, pack whole blocks (paragraphs, lists, tables, code) up to `maxTokens`.
 *    Oversized blocks are split at safe points only (see `splitBlock`).
 * 3. Start each following chunk of a section with the tail of the previous one (`overlap`), so a
 *    sentence that straddles the boundary is whole in at least one chunk.
 * 4. Prefix every chunk with its heading path ("Leave Policy > Sick leave"), which makes the chunk
 *    meaningful on its own and gives the embedding a topic to hold on to.
 *
 * Sizes use the chars / 4 estimate, so they are approximate by design.
 */
export function chunkMarkdown(body: string, options: ChunkOptions): Chunk[] {
  const out: Chunk[] = [];
  const overlapBudget = Math.floor(options.maxTokens * options.overlap);

  for (const section of parseSections(body, options.title)) {
    const headingPath = section.path.join(' > ');
    const prefix = `${headingPath}\n\n`;
    const limit = Math.max(20, options.maxTokens - tokens(prefix));
    // A block that has to be split is cut a little smaller than the limit, so each piece still has
    // room for the overlap that follows it.
    const atoms = section.blocks.flatMap((b) =>
      tokens(b.text) > limit ? splitBlock(b, Math.max(20, limit - overlapBudget)) : [b],
    );

    let blocks: Block[] = [];
    let fresh = 0; // blocks in `blocks` that are new, not carried over as overlap
    let size = 0;

    const emit = () => {
      if (fresh === 0) return;
      const content = prefix + blocks.map((b) => b.text).join('\n\n');
      out.push({ ord: out.length, headingPath, content, tokens: tokens(content) });
    };

    for (const atom of atoms) {
      const cost = tokens(atom.text) + 1;
      if (fresh > 0 && size + cost > limit) {
        emit();
        blocks = overlapTail(blocks, overlapBudget);
        // The carried tail must leave room for the next block.
        while (
          blocks.length > 0 &&
          blocks.reduce((n, b) => n + tokens(b.text) + 1, 0) + cost > limit
        ) {
          blocks.shift();
        }
        fresh = 0;
        size = blocks.reduce((n, b) => n + tokens(b.text) + 1, 0);
      }
      blocks.push(atom);
      fresh++;
      size += cost;
    }
    emit();
  }
  return out;
}
