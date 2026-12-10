import { describe, expect, it } from 'vitest';
import { ChatRequestSchema, ConfirmRequestSchema, SseEventSchema } from './index.js';

describe('ChatRequestSchema', () => {
  it('accepts a message with and without a conversation id', () => {
    expect(ChatRequestSchema.safeParse({ message: 'hi' }).success).toBe(true);
    const id = '0b5a3c64-8c38-4a53-9d0e-0f2f6b1d2a11';
    expect(ChatRequestSchema.parse({ message: 'hi', conversationId: id }).conversationId).toBe(id);
  });

  it('rejects empty, oversized and non-string messages and bad ids', () => {
    expect(ChatRequestSchema.safeParse({ message: '' }).success).toBe(false);
    expect(ChatRequestSchema.safeParse({ message: 'x'.repeat(4001) }).success).toBe(false);
    expect(ChatRequestSchema.safeParse({ message: 'x'.repeat(4000) }).success).toBe(true);
    expect(ChatRequestSchema.safeParse({ message: 42 }).success).toBe(false);
    expect(ChatRequestSchema.safeParse({ message: 'hi', conversationId: 'nope' }).success).toBe(
      false,
    );
  });
});

describe('SseEventSchema', () => {
  const uuid = '0b5a3c64-8c38-4a53-9d0e-0f2f6b1d2a11';
  const samples = [
    { event: 'token', data: { text: 'hel' } },
    { event: 'tool_call', data: { id: 'c1', name: 'get_leave', arguments: { days: 2 } } },
    { event: 'tool_result', data: { id: 'c1', name: 'get_leave', result: { left: 3 } } },
    {
      event: 'citation',
      data: {
        n: 1,
        documentId: 'd1',
        chunkId: 'c1',
        title: 'Leave Policy',
        headingPath: 'Leave Policy > Sick leave',
        score: 0.82,
      },
    },
    {
      event: 'done',
      data: {
        conversationId: uuid,
        messageId: uuid,
        usage: { promptTokens: 3, completionTokens: 4 },
      },
    },
    { event: 'error', data: { code: 'llm_unavailable', message: 'try later' } },
    {
      event: 'confirmation_required',
      data: {
        actionId: uuid,
        tool: 'hr.apply_leave',
        argsSummary: 'startDate=2026-12-25',
        expiresAt: '2026-12-10T09:35:00.000Z',
      },
    },
  ];

  it.each(samples)('accepts a $event event', (sample) => {
    expect(SseEventSchema.safeParse(sample).success).toBe(true);
  });

  it('done carries cached, false when the sender did not say', () => {
    const base = {
      conversationId: uuid,
      messageId: uuid,
      usage: { promptTokens: 0, completionTokens: 0 },
    };
    const parsed = SseEventSchema.parse({ event: 'done', data: base });
    expect(parsed.event === 'done' && parsed.data.cached).toBe(false);
    const hit = SseEventSchema.parse({ event: 'done', data: { ...base, cached: true } });
    expect(hit.event === 'done' && hit.data.cached).toBe(true);
  });

  it('rejects unknown events and malformed payloads', () => {
    expect(SseEventSchema.safeParse({ event: 'ping', data: {} }).success).toBe(false);
    expect(SseEventSchema.safeParse({ event: 'token', data: {} }).success).toBe(false);
  });
});

describe('ConfirmRequestSchema', () => {
  it('needs a uuid action id and a boolean decision', () => {
    const id = '0b5a3c64-8c38-4a53-9d0e-0f2f6b1d2a11';
    expect(ConfirmRequestSchema.safeParse({ actionId: id, approve: true }).success).toBe(true);
    expect(ConfirmRequestSchema.safeParse({ actionId: id, approve: 'yes' }).success).toBe(false);
    expect(ConfirmRequestSchema.safeParse({ actionId: 'x', approve: true }).success).toBe(false);
  });
});
