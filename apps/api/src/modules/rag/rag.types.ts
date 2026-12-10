import { RoleSchema, type Role } from '@company-ai/contracts';
import { z } from 'zod';

/** The YAML block at the top of every policy document. */
export const FrontmatterSchema = z.object({
  title: z.string().trim().min(1).max(200),
  acl_roles: z.array(RoleSchema).min(1, 'acl_roles must list at least one role'),
});

export interface ParsedDocument {
  title: string;
  aclRoles: Role[];
  /** The markdown after the frontmatter. */
  body: string;
}

export interface Chunk {
  /** Position in the document, from 0. */
  ord: number;
  /** "Leave Policy > Sick leave" */
  headingPath: string;
  /** Heading path, blank line, text. What gets embedded and shown to the model. */
  content: string;
  /** Estimated tokens of `content`. */
  tokens: number;
}

/** What names a chunk without its text: enough to say which document and section an answer used. */
export interface ChunkDescription {
  chunkId: string;
  documentId: string;
  title: string;
  sourcePath: string;
  headingPath: string;
}

export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  title: string;
  sourcePath: string;
  headingPath: string;
  content: string;
  /** Cosine similarity to the question, 0 to 1 (higher is closer). */
  score: number;
}

export interface RetrieveOptions {
  /** The caller's roles. Only documents whose `acl_roles` overlap are searched. */
  roles: readonly string[];
  /** At most this many chunks. Defaults to `RAG_TOP_K`. */
  k?: number;
  /** Drop chunks scoring below this. Defaults to `RAG_MIN_SCORE`. */
  minScore?: number;
  /** The question's vector, if the caller already embedded it with `embedQuery` (saves a model call). */
  queryEmbedding?: number[];
}

/** One chunk that was stored but will never be retrieved. */
export interface QuarantinedChunk {
  sourcePath: string;
  ord: number;
  headingPath: string;
  reason: string;
}

/**
 * Decides whether a chunk may be retrieved. Injected by the composition root (rag does not know what
 * an injection looks like): `quarantine: true` stores the chunk but never retrieves it.
 */
export type ChunkScanner = (content: string) => { quarantine: boolean; reason: string };

export interface IngestSummary {
  added: number;
  updated: number;
  unchanged: number;
  pruned: number;
  /** Chunks written this run (not the total in the database). */
  chunks: number;
  /** Chunks written this run that were quarantined (stored, never retrieved). */
  quarantined: number;
  /** Which chunks they are, so a human can review them. */
  quarantinedChunks: QuarantinedChunk[];
  /** Files that could not be ingested. The rest of the run still completes. */
  failed: { sourcePath: string; reason: string }[];
}

export interface IngestOptions {
  /** Delete documents whose file is no longer in the folder. */
  prune?: boolean;
  /**
   * Re-chunk, re-embed and re-scan every document even when its file did not change. Use it after the
   * injection rules changed, or to scan documents that were ingested before scanning existed.
   */
  force?: boolean;
}
