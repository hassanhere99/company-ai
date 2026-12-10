import { SseEventSchema, type SseEvent } from '@company-ai/contracts';
import { expect } from 'vitest';
import { createHash } from 'node:crypto';
import type { AuditEntry } from '../audit/index.js';
import { createGuardrailsService } from '../guardrails/index.js';
import type { RouterConfig } from '../router/index.js';

/** The part of a Hono app these helpers need. */
interface Requestable {
  request(path: string, init: RequestInit): Response | Promise<Response>;
}

/**
 * The same app, but every request carries `Authorization: Bearer <token>`, as a logged-in browser's
 * would. Lets the helpers below act as a particular user.
 */
export function asBearer(app: Requestable, token: string): Requestable {
  return {
    request: (path, init) =>
      app.request(path, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          authorization: `Bearer ${token}`,
        },
      }),
  };
}

/** Send `POST /chat`. A string body is sent as is (to test invalid JSON). */
export function post(app: Requestable, body: unknown) {
  return app.request('/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

/** Parse an SSE body into typed events, validating each against the contract. */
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

/** Post a message, check it streams, and return the events. */
export async function chatEvents(app: Requestable, body: unknown) {
  const res = await post(app, body);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  return parseSse(await res.text());
}

export function doneOf(events: SseEvent[]) {
  const done = events.find((e) => e.event === 'done');
  if (done?.event !== 'done') throw new Error('no done event');
  return done.data;
}

/** The streamed answer text. */
export function answerOf(events: SseEvent[]): string {
  return events
    .filter((e) => e.event === 'token')
    .map((e) => e.data.text)
    .join('');
}

/** Send `POST /chat/confirm`. */
export async function confirm(app: Requestable, body: unknown): Promise<Response> {
  return await app.request('/chat/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Confirm and return the streamed events (the answer must be a 200 event stream). */
export async function confirmEvents(app: Requestable, body: unknown) {
  const res = await confirm(app, body);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  return parseSse(await res.text());
}

/** The confirmation_required event of a stream, failing the test if there is none. */
export function confirmationOf(events: SseEvent[]) {
  const found = events.find((e) => e.event === 'confirmation_required');
  if (found?.event !== 'confirmation_required') throw new Error('no confirmation_required event');
  return found.data;
}

/** For chat tests that are not about authorization: every role may use every tool. */
export const permissiveAuth = { canUse: () => true };

/** An audit sink that keeps what it was given, so a test can read it without a database. */
export function recordingAudit() {
  const entries: AuditEntry[] = [];
  return {
    entries,
    record(entry: AuditEntry): Promise<void> {
      entries.push(entry);
      return Promise.resolve();
    },
  };
}

/**
 * The router's knobs for tests. The fake embedder scores relevant chunks 0.3 to 0.6 (a real model
 * 0.6 to 0.9), so "strong" is lower than the production default.
 */
export const testRouterConfig: RouterConfig = {
  strongScore: 0.4,
  longMessageChars: 300,
  longConversationMessages: 8,
  maxChunksForSmall: 3,
};

/** The real heuristics with the production thresholds and no classifier, so tests exercise what runs. */
export function testGuardrails() {
  return createGuardrailsService({
    thresholds: { flagAt: 4, blockAt: 8 },
    logger: { warn: () => undefined },
  });
}

/**
 * Text with this request's data markers removed (`<<DATA-... ...>>` and `<<END-...>>`), for a fake
 * model that "reads" a tool result: it wants the data, not the wrapper.
 */
export function withoutMarkers(text: string): string {
  return text.replace(/<<DATA-[0-9a-f]+ [^>\n]*>>\n/g, '').replace(/\n<<END-[0-9a-f]+>>/g, '');
}

/** The version and hash a chat service stores for a prompt template plus the guardrails' static text. */
export function expectedPromptTrace(
  prompt: { version: string; hash: string },
  guardrails: { promptTrace: { version: string; hash: string } } = testGuardrails(),
) {
  return {
    version: `${prompt.version}+${guardrails.promptTrace.version}`,
    hash: createHash('sha256')
      .update(`${prompt.hash}\n${guardrails.promptTrace.hash}`)
      .digest('hex'),
  };
}
