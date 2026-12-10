import type { Db } from '../../core/db.js';
import type { LLMProvider } from '../llm/index.js';
import { createEmbedder, type EmbedderConfig } from './rag.embedder.js';
import { EmbeddingModelMismatchError } from './rag.errors.js';
import { createIngestor } from './rag.ingest.js';
import { createRagRepo } from './rag.repo.js';
import type {
  ChunkDescription,
  ChunkScanner,
  IngestOptions,
  IngestSummary,
  RetrieveOptions,
  RetrievedChunk,
} from './rag.types.js';

export interface RagConfig extends EmbedderConfig {
  topK: number;
  minScore: number;
  chunkTokens: number;
  chunkOverlap: number;
}

export interface RagService {
  /** Read every `.md` file in `dir` and bring the database in line with it. */
  ingest(dir: string, options?: IngestOptions): Promise<IngestSummary>;
  /**
   * Chunks relevant to `query`, best first, limited to documents `roles` may read, never quarantined
   * ones, and to scores of at least `minScore`. Empty when nothing is close enough. Throws `EmbeddingModelMismatchError`
   * when the stored vectors came from another model than the configured one.
   */
  retrieve(query: string, options: RetrieveOptions): Promise<RetrievedChunk[]>;
  /**
   * The knowledge base's generation: goes up by one on every ingest that adds, changes or prunes a
   * document (and on nothing else), never down. Part of the key of every cache that holds answers
   * derived from the documents.
   */
  generation(): Promise<number>;
  /** `<provider>:<model>` of the query embeddings: vectors are only comparable within one identity. */
  readonly embeddingIdentity: string;
  /** Embed a question exactly as `retrieve` does (task prefix included), so the vector can be reused. */
  embedQuery(text: string): Promise<number[]>;
  /**
   * Title and section of the chunks with these ids (no text), in the order given. Ids that no longer
   * exist are left out. For an administrator's trace lookup: which sources did this answer have?
   */
  describeChunks(ids: string[]): Promise<ChunkDescription[]>;
}

export function createRagService({
  db,
  llm,
  config,
  scanChunk,
}: {
  db: Db;
  llm: Pick<LLMProvider, 'embed'>;
  config: RagConfig;
  /** Marks chunks that look like injection attempts as quarantined at ingest. Optional. */
  scanChunk?: ChunkScanner;
}): RagService {
  const repo = createRagRepo(db);
  const embedder = createEmbedder(llm, config);
  const ingest = createIngestor({
    repo,
    embedder,
    chunking: { maxTokens: config.chunkTokens, overlap: config.chunkOverlap },
    ...(scanChunk ? { scanChunk } : {}),
  });

  return {
    ingest,

    generation: () => repo.generation(),
    embeddingIdentity: embedder.identity,
    embedQuery: (text) => embedder.embedQuery(text),
    describeChunks: (ids) => repo.describeChunks(ids),

    async retrieve(query, { roles, k = config.topK, minScore = config.minScore, queryEmbedding }) {
      // Checked before embedding the query: no point asking the model when we must refuse anyway.
      const stored = await repo.embeddingModels();
      if (stored.some((m) => m !== embedder.identity)) {
        throw new EmbeddingModelMismatchError(stored, embedder.identity);
      }
      const embedding = queryEmbedding ?? (await embedder.embedQuery(query));
      const found = await repo.search({ embedding, roles, limit: k });
      return found.filter((c) => c.score >= minScore);
    },
  };
}
