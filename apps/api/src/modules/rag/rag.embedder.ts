import type { LLMProvider } from '../llm/index.js';
import { EmbeddingShapeError } from './rag.errors.js';
import { EMBEDDING_DIMENSIONS } from './rag.schema.js';

export interface EmbedderConfig {
  /** Model name passed to the provider. */
  model: string;
  /**
   * What the vectors are stamped with, `<provider>:<model>` (e.g. `ollama:nomic-embed-text`). The
   * same model name from the fake and from Ollama gives incompatible vectors, so the provider is
   * part of the identity.
   */
  identity: string;
  /** Put in front of every chunk before embedding. nomic: `search_document: `. */
  documentPrefix: string;
  /** Put in front of every question before embedding. nomic: `search_query: `. */
  queryPrefix: string;
  /** Texts per embedding request. */
  batchSize: number;
}

export interface Embedder {
  /** Stored in `documents.embedding_model` and compared on every search. */
  readonly identity: string;
  /** Embed chunk texts, in batches. One vector per text, in order. */
  embedDocuments(texts: string[]): Promise<number[][]>;
  /** Embed one question. */
  embedQuery(text: string): Promise<number[]>;
}

/** Applies the model's task prefixes and checks that what comes back fits the database column. */
export function createEmbedder(llm: Pick<LLMProvider, 'embed'>, config: EmbedderConfig): Embedder {
  async function embed(texts: string[]): Promise<number[][]> {
    const vectors = await llm.embed(texts, config.model);
    if (vectors.length !== texts.length) {
      throw new EmbeddingShapeError(
        `Embedding model "${config.model}" returned ${vectors.length} vectors for ${texts.length} texts`,
      );
    }
    for (const v of vectors) {
      if (v.length !== EMBEDDING_DIMENSIONS) {
        throw new EmbeddingShapeError(
          `Embedding model "${config.model}" returned ${v.length} dimensions but the database stores ${EMBEDDING_DIMENSIONS}. ` +
            'Use a 768-dimension model or change the chunks.embedding column.',
        );
      }
    }
    return vectors;
  }

  return {
    identity: config.identity,

    async embedDocuments(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += config.batchSize) {
        const batch = texts.slice(i, i + config.batchSize).map((t) => config.documentPrefix + t);
        out.push(...(await embed(batch)));
      }
      return out;
    },

    async embedQuery(text) {
      const [vector] = await embed([config.queryPrefix + text]);
      if (!vector) throw new EmbeddingShapeError('no vector returned for the query');
      return vector;
    },
  };
}
