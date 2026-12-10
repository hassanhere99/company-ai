import type { Usage } from '@company-ai/contracts';

export type { Usage };

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** A tool the model may call. `parameters` is a JSON Schema object. */
export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface Msg {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Set on assistant messages that asked for tools. */
  toolCalls?: ToolCall[];
  /** Set on tool messages: which call this answers. */
  toolCallId?: string;
  /** Set on tool messages: the tool that produced the content. Ollama wants it as `tool_name`. */
  toolName?: string;
}

export interface ChatRequest {
  model: string;
  messages: Msg[];
  tools?: ToolDef[];
  signal?: AbortSignal;
  /**
   * Make the model answer with JSON that matches this JSON Schema (Ollama's structured outputs, the
   * `format` field). For classifiers and extractors, which must return something a program can parse.
   */
  format?: Record<string, unknown>;
  /** Sampling temperature. Unset = the provider's configured default. 0 for classifiers. */
  temperature?: number;
  /** Cap on generated tokens for this call. Unset = the provider's configured cap (`LLM_MAX_OUTPUT_TOKENS`). */
  maxOutputTokens?: number;
}

export type ChatChunk =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'done'; usage: Usage };

export interface LLMProvider {
  /**
   * Stream a reply. Always ends with a `done` chunk or throws an `LLMError`.
   * Aborting `signal` makes the stream throw `LLMAbortedError`.
   */
  chat(req: ChatRequest): AsyncIterable<ChatChunk>;
  embed(texts: string[], model: string): Promise<number[][]>;
}
