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
}

export interface IngestSummary {
  added: number;
  updated: number;
  unchanged: number;
  pruned: number;
  /** Chunks written this run (not the total in the database). */
  chunks: number;
  /** Files that could not be ingested. The rest of the run still completes. */
  failed: { sourcePath: string; reason: string }[];
}

export interface IngestOptions {
  /** Delete documents whose file is no longer in the folder. */
  prune?: boolean;
}
