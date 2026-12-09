import { createFakeProvider } from './fake.provider.js';
import { createOllamaProvider } from './ollama.provider.js';
import type { LLMProvider } from './llm.types.js';

/** The slice of the app config this module needs. */
export interface LlmConfig {
  LLM_PROVIDER: 'ollama' | 'fake';
  OLLAMA_URL: string;
  LLM_TIMEOUT_MS: number;
  OLLAMA_NUM_CTX: number;
  OLLAMA_EMBED_NUM_CTX: number;
  LLM_MAX_OUTPUT_TOKENS: number;
}

/** Pick the provider named by `LLM_PROVIDER`. */
export function createLlmProvider(config: LlmConfig): LLMProvider {
  switch (config.LLM_PROVIDER) {
    case 'ollama':
      return createOllamaProvider({
        baseUrl: config.OLLAMA_URL,
        timeoutMs: config.LLM_TIMEOUT_MS,
        numCtx: config.OLLAMA_NUM_CTX,
        embedNumCtx: config.OLLAMA_EMBED_NUM_CTX,
        maxOutputTokens: config.LLM_MAX_OUTPUT_TOKENS,
      });
    case 'fake':
      return createFakeProvider();
  }
}
