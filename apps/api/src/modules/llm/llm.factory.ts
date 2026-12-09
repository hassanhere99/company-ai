import { createFakeProvider } from './fake.provider.js';
import { createOllamaProvider } from './ollama.provider.js';
import type { LLMProvider } from './llm.types.js';

/** The slice of the app config this module needs. */
export interface LlmConfig {
  LLM_PROVIDER: 'ollama' | 'fake';
  OLLAMA_URL: string;
  LLM_TIMEOUT_MS: number;
}

/** Pick the provider named by `LLM_PROVIDER`. */
export function createLlmProvider(config: LlmConfig): LLMProvider {
  switch (config.LLM_PROVIDER) {
    case 'ollama':
      return createOllamaProvider({ baseUrl: config.OLLAMA_URL, timeoutMs: config.LLM_TIMEOUT_MS });
    case 'fake':
      return createFakeProvider();
  }
}
