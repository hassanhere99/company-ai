import { describe, expect, it } from 'vitest';
import { createFakeProvider } from './fake.provider.js';
import { LLMAbortedError } from './llm.errors.js';
import type { ChatChunk } from './llm.types.js';

async function collect(stream: AsyncIterable<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const chunk of stream) out.push(chunk);
  return out;
}
const user = (content: string) => ({ role: 'user' as const, content });

describe('FakeProvider', () => {
  it('lets a rule build its reply from the request, e.g. from the system message', async () => {
    const fake = createFakeProvider({
      rules: [
        {
          when: 'who',
          reply: (req) => `I was told: ${req.messages.find((m) => m.role === 'system')?.content}`,
        },
      ],
    });
    const chunks = [];
    for await (const c of fake.chat({
      model: 'm',
      messages: [
        { role: 'system', content: 'be Acme' },
        { role: 'user', content: 'who are you' },
      ],
    }))
      chunks.push(c);
    const text = chunks.flatMap((c) => (c.type === 'text' ? [c.delta] : [])).join('');
    expect(text).toBe('I was told: be Acme');
  });

  it('streams a scripted reply word by word, then usage', async () => {
    const fake = createFakeProvider({ rules: [{ when: 'leave', reply: 'Take two days off' }] });
    const chunks = await collect(fake.chat({ model: 'm', messages: [user('apply LEAVE please')] }));
    expect(chunks.filter((c) => c.type === 'text').map((c) => c.delta)).toEqual([
      'Take ',
      'two ',
      'days ',
      'off',
    ]);
    expect(chunks.at(-1)).toEqual({
      type: 'done',
      usage: { promptTokens: 3, completionTokens: 4 },
    });
  });

  it('matches on the last user message only, with regexes too', async () => {
    const fake = createFakeProvider({ rules: [{ when: /^hello/i, reply: 'first' }] });
    const messages = [user('hello'), { role: 'assistant' as const, content: 'x' }, user('bye')];
    const chunks = await collect(fake.chat({ model: 'm', messages }));
    expect(chunks[0]).toEqual({ type: 'text', delta: 'Fake ' }); // default reply, rule did not match
  });

  it('is deterministic: same input, same output', async () => {
    const fake = createFakeProvider();
    const run = () => collect(fake.chat({ model: 'm', messages: [user('same')] }));
    expect(await run()).toEqual(await run());
  });

  it('records the requests it received', async () => {
    const fake = createFakeProvider();
    await collect(fake.chat({ model: 'big', messages: [user('x')] }));
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.model).toBe('big');
  });

  it('can fail after some tokens', async () => {
    const boom = new Error('scripted failure');
    const fake = createFakeProvider({
      rules: [{ when: 'x', reply: 'a b c d', failWith: boom, failAfterTokens: 2 }],
    });
    const seen: ChatChunk[] = [];
    await expect(
      (async () => {
        for await (const c of fake.chat({ model: 'm', messages: [user('x')] })) seen.push(c);
      })(),
    ).rejects.toBe(boom);
    expect(seen).toHaveLength(2);
  });

  it('stops with LLMAbortedError when aborted while waiting between tokens', async () => {
    const fake = createFakeProvider({ tokenDelayMs: 50 });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expect(
      collect(fake.chat({ model: 'm', messages: [user('a b c')], signal: controller.signal })),
    ).rejects.toBeInstanceOf(LLMAbortedError);
  });

  it('embeds deterministically at 768 dimensions', async () => {
    const [a, b] = await createFakeProvider().embed(['x', 'x'], 'm');
    expect(a).toHaveLength(768);
    expect(a).toEqual(b);
  });
});
