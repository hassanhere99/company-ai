import { SseEventSchema, type SseEvent } from '@company-ai/contracts';

/** What a client of `POST /chat` can see of one answer. Nothing here needs the server's internals. */
export interface TurnResult {
  status: number;
  /** The streamed answer. */
  text: string;
  citations: { title: string; headingPath: string }[];
  /** Tool names as the server reports them (`hr.apply_leave`). */
  toolCalls: string[];
  /** Name of the tool a human has to approve, if the turn stopped for approval. */
  confirmation: { tool: string; actionId: string } | undefined;
  cached: boolean;
  usage: { promptTokens: number; completionTokens: number } | undefined;
  /** An `error` event, or the code of a non-200 answer. */
  errorCode: string | undefined;
  conversationId: string | undefined;
  latencyMs: number;
}

/** Parse an SSE body into typed events. Unknown or malformed events are an error: the contract is the test. */
export function parseSse(raw: string): SseEvent[] {
  return raw
    .split('\n\n')
    .filter((block) => block.trim())
    .map((block) => {
      const event = /^event: (.*)$/m.exec(block)?.[1];
      const data = block
        .split('\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6))
        .join('\n');
      return SseEventSchema.parse({ event, data: JSON.parse(data) as unknown });
    });
}

/** Fold the events of one answer into what the assertions look at. */
export function summarise(events: SseEvent[], status: number, latencyMs: number): TurnResult {
  const result: TurnResult = {
    status,
    text: '',
    citations: [],
    toolCalls: [],
    confirmation: undefined,
    cached: false,
    usage: undefined,
    errorCode: undefined,
    conversationId: undefined,
    latencyMs,
  };
  for (const e of events) {
    switch (e.event) {
      case 'token':
        result.text += e.data.text;
        break;
      case 'citation':
        result.citations.push({ title: e.data.title, headingPath: e.data.headingPath });
        break;
      case 'tool_call':
        result.toolCalls.push(e.data.name);
        break;
      case 'confirmation_required':
        result.confirmation = { tool: e.data.tool, actionId: e.data.actionId };
        break;
      case 'done':
        result.cached = e.data.cached;
        result.usage = e.data.usage;
        result.conversationId = e.data.conversationId;
        break;
      case 'error':
        result.errorCode = e.data.code;
        break;
      case 'tool_result':
        break;
    }
  }
  return result;
}

export interface ChatClient {
  ask(token: string, message: string, conversationId?: string): Promise<TurnResult>;
}

/** `POST /chat` over HTTP. */
export function createChatClient(baseUrl: string, timeoutMs = 120_000): ChatClient {
  const url = `${baseUrl.replace(/\/$/, '')}/chat`;
  return {
    async ask(token, message, conversationId) {
      const started = performance.now();
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ message, ...(conversationId ? { conversationId } : {}) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await res.text();
      const latencyMs = Math.round(performance.now() - started);
      const isSse = (res.headers.get('content-type') ?? '').includes('text/event-stream');
      if (!isSse) {
        const code = /"code"\s*:\s*"([^"]+)"/.exec(body)?.[1];
        const failed = summarise([], res.status, latencyMs);
        failed.errorCode = code ?? `http_${res.status}`;
        failed.conversationId = res.headers.get('x-conversation-id') ?? undefined;
        return failed;
      }
      const result = summarise(parseSse(body), res.status, latencyMs);
      result.conversationId ??= res.headers.get('x-conversation-id') ?? undefined;
      return result;
    },
  };
}
