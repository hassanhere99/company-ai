export type LLMErrorCode = 'unreachable' | 'model_missing' | 'timeout' | 'aborted' | 'provider';

/**
 * Base for everything a provider can throw. `message` is written for the operator (it may name
 * hosts and commands), so callers must log it and never send it to an end user.
 */
export class LLMError extends Error {
  constructor(
    readonly code: LLMErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class OllamaUnreachableError extends LLMError {
  constructor(url: string, cause?: unknown) {
    super(
      'unreachable',
      `Cannot reach Ollama at ${url}. Start it with "docker compose -f infra/docker-compose.yml up -d ollama" ` +
        `(or "ollama serve"), or point OLLAMA_URL at the right address. Set LLM_PROVIDER=fake to run without a model.`,
      { cause },
    );
  }
}

export class ModelNotPulledError extends LLMError {
  constructor(readonly model: string) {
    super(
      'model_missing',
      `Ollama does not have model "${model}". Pull it with "scripts/pull-models.sh" ` +
        `or "ollama pull ${model}", or change MODEL_SMALL / MODEL_BIG.`,
    );
  }
}

export class LLMTimeoutError extends LLMError {
  constructor(timeoutMs: number) {
    super(
      'timeout',
      `The model did not finish within ${timeoutMs} ms. Raise LLM_TIMEOUT_MS or use a smaller model.`,
    );
  }
}

export class LLMAbortedError extends LLMError {
  constructor() {
    super('aborted', 'The request was aborted by the caller.');
  }
}

/** Anything else: an unexpected HTTP status, a malformed stream, a mid-stream error line. */
export class LLMProviderError extends LLMError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('provider', message, options);
  }
}
