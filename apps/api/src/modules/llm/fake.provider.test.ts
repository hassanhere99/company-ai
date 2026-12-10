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

  it('lets a rule answer for one model only, so two models can disagree', async () => {
    const llm = createFakeProvider({
      rules: [
        { when: 'leave', model: 'small', reply: 'Thirty days.' },
        { when: 'leave', model: 'big', reply: 'Ten days.' },
      ],
      defaultReply: () => 'no rule for this model',
    });
    const ask = async (model: string) => {
      let text = '';
      for await (const c of llm.chat({ model, messages: [{ role: 'user', content: 'leave?' }] })) {
        if (c.type === 'text') text += c.delta;
      }
      return text;
    };
    expect(await ask('small')).toBe('Thirty days.');
    expect(await ask('big')).toBe('Ten days.');
    expect(await ask('other')).toBe('no rule for this model');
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

  describe('embed: hashed bag of words', () => {
    const cosine = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * (b[i] ?? 0), 0);
    const embed = async (...texts: string[]) => createFakeProvider().embed(texts, 'm');

    it('returns unit vectors', async () => {
      const [v] = await embed('sick leave policy');
      expect(Math.hypot(...(v ?? []))).toBeCloseTo(1, 10);
    });

    it('scores texts that share words higher than texts that share none', async () => {
      const [query, related, unrelated] = await embed(
        'how many sick leaves do I get',
        'Sick leave: staff get 10 sick leave days a year',
        'Laptops are replaced every three years',
      );
      expect(cosine(query ?? [], related ?? [])).toBeGreaterThan(0.4);
      expect(cosine(query ?? [], unrelated ?? [])).toBeLessThan(0.05);
    });

    it('ignores case, plurals, punctuation and the task prefixes', async () => {
      const [a, b, c] = await embed(
        'Sick Leaves!',
        'search_query: sick leave',
        'search_document: sick leave',
      );
      expect(cosine(a ?? [], b ?? [])).toBeCloseTo(1, 10);
      expect(cosine(b ?? [], c ?? [])).toBeCloseTo(1, 10);
    });

    it('still returns a valid unit vector for text without words', async () => {
      const [v] = await embed('???', '');
      expect(Math.hypot(...(v ?? []))).toBeCloseTo(1, 10);
    });
  });

  describe('scripted tool calls', () => {
    // A model speaks wire names; the provider hands the caller the registry name.
    const call = { name: 'hr__get_leave_balance', arguments: {} };
    const toolResult = {
      role: 'tool' as const,
      content: '{"annual":3}',
      toolCallId: 'call_fake_1',
    };

    it('calls the tool first, then answers once the tool result is in the conversation', async () => {
      const fake = createFakeProvider({
        rules: [
          {
            when: 'leaves',
            toolCalls: [call],
            reply: (req) => `You have ${req.messages.at(-1)?.content}`,
          },
        ],
      });
      const first = await collect(fake.chat({ model: 'm', messages: [user('meri leaves?')] }));
      expect(first).toEqual([
        {
          type: 'tool_call',
          call: { id: 'call_fake_1', name: 'hr.get_leave_balance', arguments: {} },
        },
        { type: 'done', usage: expect.anything() as unknown },
      ]);

      const second = await collect(
        fake.chat({ model: 'm', messages: [user('meri leaves?'), toolResult] }),
      );
      expect(second.flatMap((c) => (c.type === 'text' ? [c.delta] : [])).join('')).toBe(
        'You have {"annual":3}',
      );
    });

    it('only ever sees wire names: tools, earlier tool calls and tool results are translated', async () => {
      const fake = createFakeProvider();
      await collect(
        fake.chat({
          model: 'm',
          tools: [{ name: 'hr.apply_leave', description: 'd', parameters: {} }],
          messages: [
            user('x'),
            {
              role: 'assistant',
              content: '',
              toolCalls: [{ id: 'c1', name: 'hr.apply_leave', arguments: {} }],
            },
            { role: 'tool', content: '{}', toolCallId: 'c1', toolName: 'hr.apply_leave' },
          ],
        }),
      );
      const seen = fake.calls[0];
      expect(seen?.tools?.map((t) => t.name)).toEqual(['hr__apply_leave']);
      expect(seen?.messages[1]?.toolCalls?.[0]?.name).toBe('hr__apply_leave');
      expect(seen?.messages[2]?.toolName).toBe('hr__apply_leave');
    });

    it('lets a function decide on every call, e.g. to retry after an error or never stop', async () => {
      const fake = createFakeProvider({
        rules: [{ when: 'loop', toolCalls: () => [call], reply: 'unreachable' }],
      });
      for (let i = 0; i < 3; i++) {
        const chunks = await collect(
          fake.chat({ model: 'm', messages: [user('loop'), ...(i ? [toolResult] : [])] }),
        );
        expect(chunks[0]?.type).toBe('tool_call');
      }
    });
  });
});
