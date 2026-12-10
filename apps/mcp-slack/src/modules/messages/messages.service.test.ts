import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import type { Caller } from '@company-ai/mcp-kit';
import { buildSlack, newEmail, newKey, testDb } from '../../../test/testkit.js';

/** A signed-in employee, as the service layer sees the caller. */
const as = (email: string): Caller => ({ sub: `sub-${email}`, email, roles: ['employee'] });

const slack = buildSlack();
const { messages } = slack.services;
afterAll(slack.close);

const input = (patch = {}) => ({
  channel: '#General',
  text: 'hello team',
  idempotencyKey: newKey(),
  ...patch,
});

describe('messages service', () => {
  it('stores the message with a normalised channel and the caller as author', async () => {
    const email = newEmail();
    const { message, replayed } = await messages.post(as(email), input({ channel: 'General' }));
    expect(replayed).toBe(false);
    expect(message).toMatchObject({ channel: '#general', text: 'hello team', authorEmail: email });
  });

  it('is idempotent: the same key twice gives the first message and one row', async () => {
    const email = newEmail();
    const same = input();
    const first = await messages.post(as(email), same);
    const second = await messages.post(as(email), same);
    expect(second).toMatchObject({ replayed: true, message: { id: first.message.id } });
    const rows = await testDb.execute(
      sql`select count(*)::int as n from slack.messages where author_email = ${email}`,
    );
    expect(rows[0]?.n).toBe(1);
  });

  it('writes one row when the same call arrives many times at once', async () => {
    const email = newEmail();
    const same = input();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => messages.post(as(email), same)),
    );
    expect(new Set(results.map((r) => r.message.id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
  });

  it('refuses to reuse a key for a different message', async () => {
    const email = newEmail();
    const same = input();
    await messages.post(as(email), same);
    await expect(messages.post(as(email), { ...same, text: 'something else' })).rejects.toThrow(
      /already used for a different message/,
    );
  });

  it('is backed by a unique constraint in the database', async () => {
    const email = newEmail();
    const insert = () =>
      testDb.execute(sql`
        insert into slack.messages (channel, text, author_email, idempotency_key)
        values ('#a', 't', ${email}, 'same-key-1234')`);
    await insert();
    await expect(insert()).rejects.toThrow();
  });
});
