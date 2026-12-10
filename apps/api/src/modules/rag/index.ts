export { createRagService, type RagConfig, type RagService } from './rag.service.js';
export { formatContextBlock, type MarkChunk } from './rag.context.js';
export {
  DocumentFormatError,
  EmbeddingModelMismatchError,
  EmbeddingShapeError,
} from './rag.errors.js';
export { EMBEDDING_DIMENSIONS } from './rag.schema.js';
export type {
  ChunkDescription,
  ChunkScanner,
  IngestOptions,
  IngestSummary,
  QuarantinedChunk,
  RetrieveOptions,
  RetrievedChunk,
} from './rag.types.js';
