import { SseEventSchema, type SseEvent } from '@company-ai/contracts';
import { expect } from 'vitest';

/** The part of a Hono app these helpers need. */
interface Requestable {
  request(path: string, init: RequestInit): Response | Promise<Response>;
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
