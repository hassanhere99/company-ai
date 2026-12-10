import type { SseEvent } from '@company-ai/contracts';
import { LLMError } from '../llm/index.js';
import { EmbeddingModelMismatchError, EmbeddingShapeError } from '../rag/index.js';

type ErrorEventData = Extract<SseEvent, { event: 'error' }>['data'];

/**
 * What the user may see when a model call fails. Raw text (hosts, ports, driver or provider
 * messages) never goes in here: it is logged with the request id instead.
 */
export function toClientError(err: unknown): ErrorEventData {
  if (err instanceof LLMError) {
    switch (err.code) {
      case 'unreachable':
      case 'model_missing':
        return {
          code: 'llm_unavailable',
          message: 'The language model is not available right now. Please try again later.',
        };
      case 'timeout':
        return {
          code: 'llm_timeout',
          message: 'The model took too long to answer. Please try again.',
        };
      case 'aborted':
      case 'provider':
        return { code: 'llm_error', message: 'The model failed to answer. Please try again.' };
    }
  }
  if (err instanceof EmbeddingModelMismatchError || err instanceof EmbeddingShapeError) {
    return {
      code: 'knowledge_base_unavailable',
      message: 'The company knowledge base needs to be rebuilt by an administrator.',
    };
  }
  return { code: 'internal_error', message: 'Something went wrong. Please try again.' };
}
