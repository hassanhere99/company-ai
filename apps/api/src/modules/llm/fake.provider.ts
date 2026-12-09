import { createHash } from 'node:crypto';
import { LLMAbortedError } from './llm.errors.js';
import type { ChatChunk, ChatRequest, LLMProvider, Msg } from './llm.types.js';

export interface FakeRule {
  /** String: case-insensitive substring of the last user message. RegExp: tested against it. */
  when: string | RegExp;
  /** Text, or a function of the request: lets a test script a model that reads its system prompt. */
  reply: string | ((req: ChatRequest) => string);
  /** Pause before each token. Lets tests hold a stream open (disconnects, timeouts). */
  tokenDelayMs?: number;
  /** Throw this instead of finishing, after `failAfterTokens` tokens (default 0). */
  failWith?: Error;
  failAfterTokens?: number;
}

export interface FakeProviderOptions {
  /** First matching rule wins. */
  rules?: FakeRule[];
  /** Used when no rule matches. Defaults to echoing the user's message. */
  defaultReply?: (lastUserMessage: string) => string;
  tokenDelayMs?: number;
}

export interface FakeProvider extends LLMProvider {
  /** Every chat request received, in order. Tests use it to see exactly what the model was given. */
  readonly calls: ChatRequest[];
}

const EMBEDDING_DIMENSIONS = 768;

function tokenize(text: string): string[] {
  return text.match(/\S+\s*/g) ?? [];
}

function countTokens(messages: Msg[]): number {
  return messages.reduce((sum, m) => sum + tokenize(m.content).length, 0);
}

function matches(rule: FakeRule, text: string): boolean {
  return typeof rule.when === 'string'
    ? text.toLowerCase().includes(rule.when.toLowerCase())
    : rule.when.test(text);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new LLMAbortedError());
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LLMAbortedError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Deterministic stand-in for a model: scripted replies, streamed one word at a time. */
export function createFakeProvider(options: FakeProviderOptions = {}): FakeProvider {
  const rules = options.rules ?? [];
  const defaultReply =
    options.defaultReply ?? ((last: string) => `Fake reply to: ${last || '(nothing)'}`);
  const calls: ChatRequest[] = [];

  async function* chat(req: ChatRequest): AsyncGenerator<ChatChunk> {
    calls.push(req);
    const last = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const rule = rules.find((r) => matches(r, last));
    const tokens = tokenize(
      rule ? (typeof rule.reply === 'function' ? rule.reply(req) : rule.reply) : defaultReply(last),
    );
    const delay = rule?.tokenDelayMs ?? options.tokenDelayMs ?? 0;
    const failure = rule?.failWith;
    const failAfter = rule?.failAfterTokens ?? 0;

    let sent = 0;
    for (const token of tokens) {
      if (failure && sent >= failAfter) throw failure;
      if (req.signal?.aborted) throw new LLMAbortedError();
      if (delay > 0) await sleep(delay, req.signal);
      yield { type: 'text', delta: token };
      sent++;
    }
    if (failure) throw failure;
    if (req.signal?.aborted) throw new LLMAbortedError();
    yield {
      type: 'done',
      usage: { promptTokens: countTokens(req.messages), completionTokens: tokens.length },
    };
  }

  function embed(texts: string[]): Promise<number[][]> {
    return Promise.resolve(
      texts.map((text) => {
        const digest = createHash('sha256').update(text).digest();
        return Array.from(
          { length: EMBEDDING_DIMENSIONS },
          (_, i) => ((digest[i % digest.length] ?? 0) - 128) / 128,
        );
      }),
    );
  }

  return { calls, chat, embed };
}
