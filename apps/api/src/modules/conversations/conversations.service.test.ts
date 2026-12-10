import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL } from '../../../test/test-env.js';
import { AppError } from '../../core/errors.js';
import { createDb } from '../../core/db.js';
import { createConversationsService } from './index.js';

const { db, close } = createDb(TEST_DATABASE_URL);
const service = createConversationsService({ db });
afterAll(close);

const newUser = () => `user-${randomUUID()}`;

describe('conversations service (real Postgres)', () => {
  it('creates a conversation and returns messages in the order they were appended', async () => {
    const user = newUser();
    const conv = await service.create(user);
    await service.append(user, conv.id, { role: 'user', content: 'first' });
    await service.append(user, conv.id, { role: 'assistant', content: 'second' });
    await service.append(user, conv.id, { role: 'user', content: 'third' });

    const history = await service.loadHistory(user, conv.id);
    expect(history.map((m) => [m.role, m.content])).toEqual([
      ['user', 'first'],
      ['assistant', 'second'],
      ['user', 'third'],
    ]);
    expect(history.every((m) => m.interrupted === false)).toBe(true);
  });

  it('stores tool calls on the assistant message and the result as a tool message, in order', async () => {
    const user = newUser();
    const conv = await service.create(user);
    const call = { id: 'call_1', name: 'hr.get_leave_balance', arguments: { who: 'me' } };
    await service.append(user, conv.id, { role: 'user', content: 'meri leaves?' });
    await service.append(user, conv.id, { role: 'assistant', content: '', toolCalls: [call] });
    await service.append(user, conv.id, {
      role: 'tool',
      content: '{"annual":6}',
      toolCallId: 'call_1',
      toolName: 'hr.get_leave_balance',
    });

    const [, asked, result] = await service.loadHistory(user, conv.id);
    expect(asked).toMatchObject({ role: 'assistant', toolCalls: [call], toolCallId: null });
    expect(result).toMatchObject({
      role: 'tool',
      content: '{"annual":6}',
      toolCallId: 'call_1',
      toolName: 'hr.get_leave_balance',
      toolCalls: null,
    });
  });

  it('stores the interrupted flag', async () => {
    const user = newUser();
    const conv = await service.create(user);
    await service.append(user, conv.id, {
      role: 'assistant',
      content: 'half an ans',
      interrupted: true,
    });
    expect((await service.loadHistory(user, conv.id))[0]?.interrupted).toBe(true);
  });

  it('flags an answer that was replayed from the cache, and defaults to false', async () => {
    const user = newUser();
    const conv = await service.create(user);
    await service.append(user, conv.id, { role: 'assistant', content: 'generated' });
    await service.append(user, conv.id, { role: 'assistant', content: 'replayed', cached: true });
    const history = await service.loadHistory(user, conv.id);
    expect(history.map((m) => m.cached)).toEqual([false, true]);
  });

  it('stores the prompt version and hash on an assistant message and returns them', async () => {
    const user = newUser();
    const conv = await service.create(user);
    await service.append(user, conv.id, { role: 'user', content: 'hi' });
    const saved = await service.append(user, conv.id, {
      role: 'assistant',
      content: 'hello',
      prompt: { version: 'v1', hash: 'abc123' },
    });
    expect(saved).toMatchObject({ promptVersion: 'v1', promptHash: 'abc123' });

    const history = await service.loadHistory(user, conv.id);
    expect(history.map((m) => [m.promptVersion, m.promptHash])).toEqual([
      [null, null],
      ['v1', 'abc123'],
    ]);
  });

  it('stores the ids of the retrieved chunks on an answer, in order, and defaults to none', async () => {
    const user = newUser();
    const conv = await service.create(user);
    const ids = [randomUUID(), randomUUID()];
    await service.append(user, conv.id, { role: 'user', content: 'q' });
    await service.append(user, conv.id, {
      role: 'assistant',
      content: 'a [1] [2]',
      contextChunkIds: ids,
    });
    // The ids point at chunks that a later re-ingest may replace, so there is no foreign key.
    const history = await service.loadHistory(user, conv.id);
    expect(history.map((m) => m.contextChunkIds)).toEqual([[], ids]);
  });

  it('keeps conversations separate', async () => {
    const user = newUser();
    const a = await service.create(user);
    const b = await service.create(user);
    await service.append(user, a.id, { role: 'user', content: 'in a' });
    expect(await service.loadHistory(user, b.id)).toEqual([]);
  });

  it("answers 404 for another user's conversation, identical to a missing one", async () => {
    const owner = newUser();
    const intruder = newUser();
    const conv = await service.create(owner);
    await service.append(owner, conv.id, { role: 'user', content: 'secret' });

    const foreign = await service.loadHistory(intruder, conv.id).catch((e: unknown) => e);
    const missing = await service.loadHistory(intruder, randomUUID()).catch((e: unknown) => e);
    for (const err of [foreign, missing]) {
      expect(err).toBeInstanceOf(AppError);
      expect(err).toMatchObject({ status: 404, code: 'not_found' });
    }
    expect((foreign as AppError).message).toBe((missing as AppError).message);

    await expect(
      service.append(intruder, conv.id, { role: 'user', content: 'injected' }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await service.loadHistory(owner, conv.id)).toHaveLength(1);
  });
});

describe('model, route and trace id', () => {
  const traceId = 'a'.repeat(32);

  it('stores which model wrote an answer, its router tier and the trace of the request', async () => {
    const user = newUser();
    const conv = await service.create(user);
    await service.append(user, conv.id, { role: 'user', content: 'q', traceId });
    const answer = await service.append(user, conv.id, {
      role: 'assistant',
      content: 'a',
      model: 'qwen2.5:1.5b',
      route: 'small',
      traceId,
    });
    expect(answer).toMatchObject({ model: 'qwen2.5:1.5b', route: 'small', traceId });
    const [question] = await service.loadHistory(user, conv.id);
    expect(question).toMatchObject({ model: null, route: null, traceId });
  });

  it('has null model, route and trace on a message that was stored without them', async () => {
    const user = newUser();
    const conv = await service.create(user);
    const m = await service.append(user, conv.id, { role: 'assistant', content: 'a' });
    expect(m).toMatchObject({ model: null, route: null, traceId: null });
  });

  it('finds every message of a trace, and any message by id with its owner (administrators only)', async () => {
    const user = newUser();
    const trace = randomUUID().replaceAll('-', '');
    const conv = await service.create(user);
    await service.append(user, conv.id, { role: 'user', content: 'q', traceId: trace });
    const answer = await service.append(user, conv.id, {
      role: 'assistant',
      content: 'a',
      traceId: trace,
    });
    await service.append(user, conv.id, {
      role: 'user',
      content: 'later',
      traceId: 'c'.repeat(32),
    });

    expect((await service.listByTrace(trace)).map((m) => m.content)).toEqual(['q', 'a']);
    expect(await service.findMessage(answer.id)).toMatchObject({ ownerId: user, content: 'a' });
    expect(await service.findMessage(randomUUID())).toBeUndefined();
  });
});
