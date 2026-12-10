import { CitationEventSchema } from '@company-ai/contracts';
import { z } from 'zod';

/** A source of a cached answer: the same shape as the `citation` event the client receives. */
export const CachedCitationSchema = CitationEventSchema.shape.data;
export type CachedCitation = z.infer<typeof CachedCitationSchema>;

/** What an entry holds, in Redis and in the semantic table alike. */
export const CachedAnswerSchema = z.object({
  /** The redacted answer: what the first asker's client received, with no personal addresses kept. */
  answer: z.string().min(1),
  citations: z.array(CachedCitationSchema),
  /** The model id that produced it. Part of the scope: an entry is only found while that model is configured. */
  model: z.string().min(1),
});
export type CachedAnswer = z.infer<typeof CachedAnswerSchema>;

/**
 * Everything an entry is only valid for. Two askers share an entry if and only if their scope keys are
 * equal: there is no "close enough" scope.
 */
export interface CacheContext {
  /** The roles of the asker's token. They decide which documents the answer may be built from. */
  roles: readonly string[];
  /** The knowledge base's generation: re-ingesting changes it. */
  generation: number;
  /** Hash of everything the model is told (prompt template and guardrails text). */
  promptHash: string;
  /** The language the answer is written in (follows the question). */
  language: string;
}

export interface ScopeParts extends CacheContext {
  model: string;
}

export type CacheHit = CachedAnswer & {
  kind: 'exact' | 'semantic';
  /** Cosine similarity of the matched question (1 for an exact hit). */
  similarity: number;
};

export interface CacheLookup {
  hit?: CacheHit;
  /**
   * The question's embedding, if the semantic cache computed it. On a miss it is handed back so
   * retrieval and the later `store` do not embed the same text again.
   */
  queryEmbedding?: number[];
}
