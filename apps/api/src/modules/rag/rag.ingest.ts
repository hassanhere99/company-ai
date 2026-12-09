import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { Embedder } from './rag.embedder.js';
import { chunkMarkdown } from './rag.chunker.js';
import { parseDocument } from './rag.frontmatter.js';
import type { RagRepo } from './rag.repo.js';
import type { IngestOptions, IngestSummary } from './rag.types.js';

export interface IngestDeps {
  repo: RagRepo;
  embedder: Embedder;
  chunking: { maxTokens: number; overlap: number };
}

/** Every `.md` file under `dir`, as paths relative to it with `/` separators. Sorted. */
async function listMarkdown(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => relative(dir, join(e.parentPath, e.name)).split(sep).join('/'))
    .sort();
}

export function createIngestor({ repo, embedder, chunking }: IngestDeps) {
  return async function ingest(dir: string, options: IngestOptions = {}): Promise<IngestSummary> {
    const paths = await listMarkdown(dir);
    // Pruning against an empty folder would wipe the whole knowledge base after a typo in the path.
    if (paths.length === 0) throw new Error(`No .md files found in ${dir}`);

    const stored = new Map((await repo.listDocuments()).map((d) => [d.sourcePath, d]));
    const summary: IngestSummary = {
      added: 0,
      updated: 0,
      unchanged: 0,
      pruned: 0,
      chunks: 0,
      failed: [],
    };

    for (const sourcePath of paths) {
      try {
        const raw = await readFile(join(dir, sourcePath));
        const sha256 = createHash('sha256').update(raw).digest('hex');
        const existing = stored.get(sourcePath);
        // Same file embedded with the same model: nothing to do. A different model means the old
        // vectors are unusable, so the document is redone even though the file did not change.
        if (existing?.sha256 === sha256 && existing.embeddingModel === embedder.identity) {
          summary.unchanged++;
          continue;
        }

        const doc = parseDocument(raw.toString('utf8'), sourcePath);
        const pieces = chunkMarkdown(doc.body, { title: doc.title, ...chunking });
        // Embedding happens before the transaction: if it fails, the old chunks stay as they were.
        const vectors = await embedder.embedDocuments(pieces.map((p) => p.content));
        await repo.replaceDocument({
          sourcePath,
          title: doc.title,
          aclRoles: doc.aclRoles,
          sha256,
          embeddingModel: embedder.identity,
          chunks: pieces.map((p, i) => ({
            ord: p.ord,
            headingPath: p.headingPath,
            content: p.content,
            embedding: vectors[i] ?? [],
          })),
        });
        summary.chunks += pieces.length;
        if (existing) summary.updated++;
        else summary.added++;
      } catch (err) {
        summary.failed.push({
          sourcePath,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (options.prune) {
      const onDisk = new Set(paths);
      const gone = [...stored.values()].filter((d) => !onDisk.has(d.sourcePath));
      summary.pruned = await repo.deleteDocuments(gone.map((d) => d.id));
    }
    if (summary.added + summary.updated + summary.pruned > 0) await repo.vacuumChunks();
    return summary;
  };
}
