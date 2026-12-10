import { describe, expect, it, vi } from 'vitest';
import {
  LLMAbortedError,
  LLMProviderError,
  LLMTimeoutError,
  ModelNotPulledError,
  OllamaUnreachableError,
} from './llm.errors.js';
import type { ChatChunk, LLMProvider } from './llm.types.js';
import { createOllamaProvider } from './ollama.provider.js';

const encoder = new TextEncoder();

/** A streamed Response whose body emits the given byte chunks, then (optionally) hangs. */
function streamResponse(
  chunks: (string | Uint8Array)[],
  opts: { hang?: boolean; signal?: AbortSignal | null; status?: number } = {},
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(typeof c === 'string' ? encoder.encode(c) : c);
      if (!opts.hang) controller.close();
      // Like real fetch: aborting the request errors the body stream.
      opts.signal?.addEventListener('abort', () => controller.error(opts.signal?.reason));
    },
  });
  return new Response(body, { status: opts.status ?? 200 });
}

function sentBody(init: RequestInit | undefined): unknown {
  if (typeof init?.body !== 'string') throw new Error('request body is not a string');
  return JSON.parse(init.body);
}

const line = (obj: unknown) => JSON.stringify(obj) + '\n';
const text = (content: string) => line({ message: { role: 'assistant', content }, done: false });
const doneLine = line({ done: true, prompt_eval_count: 11, eval_count: 7 });

function provider(fetchImpl: typeof fetch, timeoutMs = 5000): LLMProvider {
  return createOllamaProvider({
    baseUrl: 'http://ollama.test:11434/',
    timeoutMs,
    numCtx: 8192,
    embedNumCtx: 2048,
    maxOutputTokens: 1024,
    fetch: fetchImpl,
  });
}

async function collect(stream: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}

const req = { model: 'qwen2.5:1.5b', messages: [{ role: 'user' as const, content: 'hi' }] };

describe('OllamaProvider.chat', () => {
  it('sends a streaming /api/chat request and maps text and usage', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(streamResponse([text('Hel'), text('lo'), doneLine])),
    );
    const chunks = await collect(provider(fetchMock).chat(req));

    expect(chunks).toEqual([
      { type: 'text', delta: 'Hel' },
      { type: 'text', delta: 'lo' },
      { type: 'done', usage: { promptTokens: 11, completionTokens: 7 } },
    ]);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('http://ollama.test:11434/api/chat');
    expect(sentBody(init)).toEqual({
      model: 'qwen2.5:1.5b',
      stream: true,
      options: { num_ctx: 8192, num_predict: 1024 },
      messages: [{ role: 'user', content: 'hi' }],
    });
  });

  it('reassembles a JSON line that is split across network chunks', async () => {
    const whole = text('Namaste') + doneLine;
    const cut = whole.indexOf('Nam') + 2; // inside the first line, mid-word
    const fetchMock = () =>
      Promise.resolve(
        streamResponse([whole.slice(0, cut), whole.slice(cut, cut + 9), whole.slice(cut + 9)]),
      );
    const chunks = await collect(provider(fetchMock).chat(req));
    expect(chunks.map((c) => c.type)).toEqual(['text', 'done']);
    expect(chunks[0]).toEqual({ type: 'text', delta: 'Namaste' });
  });

  it('handles a multi-byte character split between chunks and a final line without newline', async () => {
    const bytes = encoder.encode(text('नमस्ते') + doneLine.trimEnd());
    const cut = bytes.indexOf(0xa8) + 1; // inside a 3-byte Devanagari character
    const fetchMock = () =>
      Promise.resolve(streamResponse([bytes.slice(0, cut), bytes.slice(cut)]));
    const chunks = await collect(provider(fetchMock).chat(req));
    expect(chunks[0]).toEqual({ type: 'text', delta: 'नमस्ते' });
    expect(chunks[1]).toMatchObject({ type: 'done' });
  });

  it('maps tool calls to chunks with generated ids', async () => {
    const toolLine = line({
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: 'get_leave', arguments: { days: 2 } } }],
      },
      done: false,
    });
    const fetchMock = () => Promise.resolve(streamResponse([toolLine, doneLine]));
    const chunks = await collect(provider(fetchMock).chat(req));
    expect(chunks[0]).toEqual({
      type: 'tool_call',
      call: { id: 'call_1', name: 'get_leave', arguments: { days: 2 } },
    });
  });

  it('sends tools, the assistant tool call and the tool result in the Ollama shape', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(streamResponse([doneLine])));
    await collect(
      provider(fetchMock).chat({
        model: 'qwen2.5:7b',
        tools: [{ name: 'hr.get_salary', description: 'd', parameters: { type: 'object' } }],
        messages: [
          { role: 'user', content: 'salary?' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              { id: 'call_1', name: 'hr.get_salary', arguments: { employeeEmail: 'a@b.c' } },
            ],
          },
          {
            role: 'tool',
            content: '{"monthlyAmount":1}',
            toolCallId: 'call_1',
            toolName: 'hr.get_salary',
          },
        ],
      }),
    );
    const body = sentBody(fetchMock.mock.calls[0]?.[1]) as {
      tools: unknown[];
      messages: Record<string, unknown>[];
    };
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: { name: 'hr__get_salary', description: 'd', parameters: { type: 'object' } },
      },
    ]);
    expect(body.messages[1]).toMatchObject({
      role: 'assistant',
      tool_calls: [{ function: { name: 'hr__get_salary', arguments: { employeeEmail: 'a@b.c' } } }],
    });
    expect(body.messages[2]).toEqual({
      role: 'tool',
      content: '{"monthlyAmount":1}',
      tool_name: 'hr__get_salary',
    });
  });

  it('sends only wire tool names to Ollama and gives the caller registry names back', async () => {
    const toolLine = line({
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: 'hr__apply_leave', arguments: {} } }],
      },
      done: false,
    });
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(streamResponse([toolLine, doneLine])),
    );
    const chunks = await collect(
      provider(fetchMock).chat({
        ...req,
        tools: [{ name: 'hr.apply_leave', description: 'd', parameters: { type: 'object' } }],
      }),
    );
    expect(JSON.stringify(sentBody(fetchMock.mock.calls[0]?.[1]))).not.toMatch(/hr\.apply_leave/);
    expect(chunks[0]).toMatchObject({ type: 'tool_call', call: { name: 'hr.apply_leave' } });
  });

  it('aborts mid-stream: yields what arrived, then throws LLMAbortedError', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn<typeof fetch>((_url, init) =>
      Promise.resolve(streamResponse([text('partial ')], { hang: true, signal: init?.signal })),
    );
    const received: ChatChunk[] = [];
    const run = (async () => {
      for await (const chunk of provider(fetchMock).chat({ ...req, signal: controller.signal })) {
        received.push(chunk);
        controller.abort();
      }
    })();
    await expect(run).rejects.toBeInstanceOf(LLMAbortedError);
    expect(received).toEqual([{ type: 'text', delta: 'partial ' }]);
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const fetchMock: typeof fetch = (_url, init) =>
      init?.signal?.aborted
        ? Promise.reject(new Error('aborted'))
        : Promise.resolve(streamResponse([doneLine]));
    const aborted = AbortSignal.abort();
    await expect(
      collect(provider(fetchMock).chat({ ...req, signal: aborted })),
    ).rejects.toBeInstanceOf(LLMAbortedError);
  });

  it('times out a stream that stops producing', async () => {
    const fetchMock = vi.fn<typeof fetch>((_url, init) =>
      Promise.resolve(streamResponse([text('slow ')], { hang: true, signal: init?.signal })),
    );
    await expect(collect(provider(fetchMock, 30).chat(req))).rejects.toBeInstanceOf(
      LLMTimeoutError,
    );
  });

  it('throws OllamaUnreachableError with an actionable message when the connection fails', async () => {
    const fetchMock = () => Promise.reject(new TypeError('fetch failed'));
    const err = await collect(provider(fetchMock).chat(req)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OllamaUnreachableError);
    expect((err as Error).message).toContain('http://ollama.test:11434');
    expect((err as Error).message).toContain('docker compose');
    expect((err as Error).message).toContain('OLLAMA_URL');
  });

  it('throws ModelNotPulledError on the 404 "model not found" body', async () => {
    const fetchMock = () =>
      Promise.resolve(
        new Response(JSON.stringify({ error: "model 'qwen2.5:1.5b' not found" }), { status: 404 }),
      );
    const err = await collect(provider(fetchMock).chat(req)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelNotPulledError);
    expect((err as Error).message).toContain('ollama pull qwen2.5:1.5b');
  });

  it('throws LLMProviderError for other HTTP failures', async () => {
    const fetchMock = () => Promise.resolve(new Response('boom', { status: 500 }));
    await expect(collect(provider(fetchMock).chat(req))).rejects.toBeInstanceOf(LLMProviderError);
  });

  it('throws LLMProviderError on an error line, a malformed line, or a stream that ends early', async () => {
    const errorLine = () => Promise.resolve(streamResponse([line({ error: 'out of memory' })]));
    const garbage = () => Promise.resolve(streamResponse(['not json\n']));
    const early = () => Promise.resolve(streamResponse([text('half')]));
    for (const f of [errorLine, garbage, early]) {
      await expect(collect(provider(f).chat(req))).rejects.toBeInstanceOf(LLMProviderError);
    }
  });
});

describe('OllamaProvider.embed', () => {
  it('posts to /api/embed and returns the vectors', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        Response.json({
          embeddings: [
            [0.1, 0.2],
            [0.3, 0.4],
          ],
        }),
      ),
    );
    const vectors = await provider(fetchMock).embed(['a', 'b'], 'nomic-embed-text');
    expect(vectors).toEqual([
      [0.1, 0.2],
      [0.3, 0.4],
    ]);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('http://ollama.test:11434/api/embed');
    // Options are explicit, never Ollama's defaults.
    expect(sentBody(init)).toEqual({
      model: 'nomic-embed-text',
      input: ['a', 'b'],
      truncate: false,
      options: { num_ctx: 2048 },
    });
  });

  it('maps an unreachable server to OllamaUnreachableError', async () => {
    const fetchMock = () => Promise.reject(new TypeError('fetch failed'));
    await expect(provider(fetchMock).embed(['a'], 'm')).rejects.toBeInstanceOf(
      OllamaUnreachableError,
    );
  });
});

describe('OllamaProvider.chat structured output', () => {
  it('sends format, temperature and a lower output cap in the request, and nothing extra otherwise', async () => {
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(streamResponse([text('{"ok":true}'), doneLine])),
    );
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
    await collect(
      provider(fetchMock).chat({ ...req, format: schema, temperature: 0, maxOutputTokens: 100 }),
    );
    expect(sentBody(fetchMock.mock.calls[0]?.[1])).toEqual({
      model: 'qwen2.5:1.5b',
      stream: true,
      options: { num_ctx: 8192, num_predict: 100, temperature: 0 },
      format: schema,
      messages: [{ role: 'user', content: 'hi' }],
    });
  });

  it('never lets a request raise the configured output cap', async () => {
    const fetchMock = vi.fn<typeof fetch>(() => Promise.resolve(streamResponse([doneLine])));
    await collect(provider(fetchMock).chat({ ...req, maxOutputTokens: 999_999 }));
    expect(sentBody(fetchMock.mock.calls[0]?.[1])).toMatchObject({
      options: { num_ctx: 8192, num_predict: 1024 },
    });
  });
});
