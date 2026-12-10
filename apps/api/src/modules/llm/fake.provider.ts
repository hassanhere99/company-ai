import { createHash } from 'node:crypto';
import { LLMAbortedError } from './llm.errors.js';
import { withWireToolNames } from './llm.wire.js';
import type { ChatChunk, ChatRequest, LLMProvider, Msg, ToolCall } from './llm.types.js';

/** A tool call a rule makes. The id is assigned by the fake. */
export type FakeToolCall = Omit<ToolCall, 'id'>;

export interface FakeRule {
  /** String: case-insensitive substring of the last user message. RegExp: tested against it. */
  when: string | RegExp;
  /**
   * Only answer for this model id (`req.model`). Lets a test script two models that answer differently,
   * e.g. a small one that refuses and a big one that knows. Unset: any model.
   */
  model?: string;
  /** Text, or a function of the request: lets a test script a model that reads its system prompt. */
  reply: string | ((req: ChatRequest) => string);
  /** Pause before each token. Lets tests hold a stream open (disconnects, timeouts). */
  tokenDelayMs?: number;
  /**
   * Make the fake call tools instead of answering, like a model that decided to use a tool.
   * - An array: call these tools while the last message is NOT a tool result. Once the tool result
   *   is in, the rule answers with `reply` (which can read the result from `req.messages`).
   * - A function of the request: asked on every model call; an empty array means "answer now".
   *   Use it to script a model that retries after an error, or one that never stops calling tools.
   */
  toolCalls?: FakeToolCall[] | ((req: ChatRequest) => FakeToolCall[]);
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

/** Task prefixes some real embedding models need (nomic: "search_document: "). They carry no meaning here. */
const TASK_PREFIX = /^(search_document|search_query|classification|clustering): /;

/** Words too common to say anything about a topic. Real embedding models learn this; the fake is told. */
const STOP_WORDS = new Set(
  'a an the of to in on at for and or is are was be do does did i we you me my our your it its this that with as by from how what which who can will have has get'.split(
    ' ',
  ),
);

/** Lower-case words with a trailing plural "s" removed, so "leaves" and "leave" meet. */
function words(text: string): string[] {
  return (
    text
      .replace(TASK_PREFIX, '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  )
    .filter((w) => !STOP_WORDS.has(w))
    .map((w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w));
}

/**
 * A deterministic stand-in for an embedding model: every word is hashed to one of 768 slots (with a
 * sign), counts are added up, and the vector is scaled to length 1. Two texts that share words
 * point the same way, so cosine similarity is high; texts that share none score about 0. Not
 * semantic (it cannot know "pay" and "salary" are related), but real enough for retrieval tests.
 */
function hashedBagOfWords(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const word of words(text)) {
    const digest = createHash('sha256').update(word).digest();
    const slot = digest.readUInt32BE(0) % EMBEDDING_DIMENSIONS;
    vector[slot] = (vector[slot] ?? 0) + ((digest[4] ?? 0) % 2 === 0 ? 1 : -1);
  }
  const length = Math.hypot(...vector);
  if (length === 0) {
    vector[0] = 1; // text with no words: any fixed unit vector, so cosine never divides by zero
    return vector;
  }
  return vector.map((v) => v / length);
}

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

function scriptedToolCalls(rule: FakeRule, req: ChatRequest): FakeToolCall[] {
  if (!rule.toolCalls) return [];
  if (typeof rule.toolCalls === 'function') return rule.toolCalls(req);
  return req.messages.at(-1)?.role === 'tool' ? [] : rule.toolCalls;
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
  let toolCallSeq = 0;

  async function* chat(req: ChatRequest): AsyncGenerator<ChatChunk> {
    calls.push(req);
    const last = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    const rule = rules.find(
      (r) => matches(r, last) && (r.model === undefined || r.model === req.model),
    );

    const toolCalls = rule ? scriptedToolCalls(rule, req) : [];
    if (toolCalls.length > 0) {
      for (const call of toolCalls) {
        yield { type: 'tool_call', call: { ...call, id: `call_fake_${++toolCallSeq}` } };
      }
      yield {
        type: 'done',
        usage: { promptTokens: countTokens(req.messages), completionTokens: 0 },
      };
      return;
    }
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
    return Promise.resolve(texts.map(hashedBagOfWords));
  }

  // Like a real model, the fake sees and speaks wire tool names (`hr__apply_leave`): `calls` holds
  // what it was given, and the `toolCalls` of a rule are what it says. Callers get registry names.
  return withWireToolNames({ calls, chat, embed });
}
