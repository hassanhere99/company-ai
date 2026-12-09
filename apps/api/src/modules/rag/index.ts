export { createRagService, type RagConfig, type RagService } from './rag.service.js';
export { formatContextBlock } from './rag.context.js';
export {
  DocumentFormatError,
  EmbeddingModelMismatchError,
  EmbeddingShapeError,
} from './rag.errors.js';
export { EMBEDDING_DIMENSIONS } from './rag.schema.js';
export type { IngestOptions, IngestSummary, RetrieveOptions, RetrievedChunk } from './rag.types.js';
