import { z } from 'zod';
import {
  LLMAbortedError,
  LLMError,
  LLMProviderError,
  LLMTimeoutError,
  ModelNotPulledError,
  OllamaUnreachableError,
} from './llm.errors.js';
import { withWireToolNames } from './llm.wire.js';
import type { ChatChunk, ChatRequest, LLMProvider, Msg } from './llm.types.js';

export interface OllamaProviderOptions {
  baseUrl: string;
  /** Upper bound for one whole request, including streaming the answer. */
  timeoutMs: number;
  /** Sent as `options.num_ctx` on every chat. Without it Ollama uses a small default and silently
   * cuts the start of a long prompt, which is where the system prompt sits. */
  numCtx: number;
  /** Sent as `options.num_predict`: the most tokens the model may generate. */
  maxOutputTokens: number;
  /** Sent as `options.num_ctx` on every embedding call, for the same reason as `numCtx`. */
  embedNumCtx: number;
  /** Injectable for tests; defaults to the global fetch. */
  fetch?: typeof fetch;
}

/** One line of Ollama's NDJSON stream (only the fields we use). */
const StreamLineSchema = z.object({
  error: z.string().optional(),
  message: z
    .object({
      content: z.string().optional(),
      tool_calls: z
        .array(z.object({ function: z.object({ name: z.string(), arguments: z.unknown() }) }))
        .optional(),
    })
    .optional(),
  done: z.boolean().optional(),
  prompt_eval_count: z.number().optional(),
  eval_count: z.number().optional(),
});

const EmbedResponseSchema = z.object({ embeddings: z.array(z.array(z.number())) });

function toOllamaMessage(m: Msg) {
  return {
    role: m.role,
    content: m.content,
    ...(m.role === 'tool' && m.toolName ? { tool_name: m.toolName } : {}),
    ...(m.toolCalls
      ? {
          tool_calls: m.toolCalls.map((c) => ({
            function: { name: c.name, arguments: c.arguments },
          })),
        }
      : {}),
  };
}

export function createOllamaProvider(options: OllamaProviderOptions): LLMProvider {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const doFetch = options.fetch ?? fetch;

  /** Merge the caller's signal with the timeout, and tell the two apart afterwards. */
  function withTimeout(signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(options.timeoutMs);
    return {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      /** Translate a failure into the right typed error. */
      classify: (err: unknown): never => {
        if (signal?.aborted) throw new LLMAbortedError();
        if (timeout.aborted) throw new LLMTimeoutError(options.timeoutMs);
        throw err;
      },
    };
  }

  async function post(path: string, body: unknown, signal: AbortSignal, model: string) {
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err; // classified by the caller
      throw new OllamaUnreachableError(baseUrl, err);
    }
    if (res.ok) return res;

    const text = await res.text().catch(() => '');
    if (res.status === 404 && /not found/i.test(text)) throw new ModelNotPulledError(model);
    throw new LLMProviderError(`Ollama returned HTTP ${res.status}: ${text.slice(0, 300)}`);
  }

  async function* chat(req: ChatRequest): AsyncGenerator<ChatChunk> {
    const { signal, classify } = withTimeout(req.signal);
    const body = {
      model: req.model,
      stream: true,
      // Every option is explicit; a per-request cap or temperature only narrows the configured ones.
      options: {
        num_ctx: options.numCtx,
        num_predict: Math.min(
          req.maxOutputTokens ?? options.maxOutputTokens,
          options.maxOutputTokens,
        ),
        ...(req.temperature === undefined ? {} : { temperature: req.temperature }),
      },
      messages: req.messages.map(toOllamaMessage),
      ...(req.format ? { format: req.format } : {}),
      ...(req.tools?.length
        ? {
            tools: req.tools.map((t) => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          }
        : {}),
    };

    try {
      const res = await post('/api/chat', body, signal, req.model);
      if (!res.body) throw new LLMProviderError('Ollama returned an empty response body');

      const decoder = new TextDecoder();
      const reader: ReadableStreamDefaultReader<Uint8Array> = res.body.getReader();
      let buffer = '';
      let toolCallSeq = 0;
      let finished = false;

      // Turn one complete NDJSON line into zero or more chunks.
      const handleLine = (line: string): ChatChunk[] => {
        let parsed;
        try {
          parsed = StreamLineSchema.parse(JSON.parse(line));
        } catch (err) {
          throw new LLMProviderError('Ollama sent a malformed stream line', { cause: err });
        }
        if (parsed.error) throw new LLMProviderError(`Ollama reported an error: ${parsed.error}`);
        const chunks: ChatChunk[] = [];
        if (parsed.message?.content) chunks.push({ type: 'text', delta: parsed.message.content });
        for (const call of parsed.message?.tool_calls ?? []) {
          const args = call.function.arguments;
          chunks.push({
            type: 'tool_call',
            call: {
              id: `call_${++toolCallSeq}`,
              name: call.function.name,
              arguments: args && typeof args === 'object' ? (args as Record<string, unknown>) : {},
            },
          });
        }
        if (parsed.done) {
          finished = true;
          chunks.push({
            type: 'done',
            usage: {
              promptTokens: parsed.prompt_eval_count ?? 0,
              completionTokens: parsed.eval_count ?? 0,
            },
          });
        }
        return chunks;
      };

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          // A network chunk can end mid-line (or mid-UTF-8 character): keep the tail for next time.
          buffer += decoder.decode(value, { stream: true });
          let newline: number;
          while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (line) yield* handleLine(line);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) yield* handleLine(buffer.trim());
      } finally {
        reader.cancel().catch(() => undefined);
      }

      if (!finished) throw new LLMProviderError('Ollama closed the stream before it finished');
    } catch (err) {
      if (signal.aborted) classify(err);
      if (err instanceof LLMError) throw err;
      throw new LLMProviderError('Ollama stream failed', { cause: err });
    }
  }

  async function embed(texts: string[], model: string): Promise<number[][]> {
    const { signal, classify } = withTimeout();
    try {
      // Every option is explicit: Ollama's defaults would truncate silently and change between versions.
      const body = {
        model,
        input: texts,
        truncate: false, // a text that does not fit is an error, not a quietly shortened vector
        options: { num_ctx: options.embedNumCtx },
      };
      const res = await post('/api/embed', body, signal, model);
      return EmbedResponseSchema.parse(await res.json()).embeddings;
    } catch (err) {
      if (signal.aborted) classify(err);
      if (err instanceof LLMError) throw err;
      throw new LLMProviderError('Ollama embed failed', { cause: err });
    }
  }

  // The model only ever sees wire tool names (see llm.wire.ts).
  return withWireToolNames({ chat, embed });
}
