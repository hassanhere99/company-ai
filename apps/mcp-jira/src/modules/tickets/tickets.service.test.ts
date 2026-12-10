import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import type { Caller } from '@company-ai/mcp-kit';
import { buildJira, newEmail, newKey, testDb } from '../../../test/testkit.js';

/** A signed-in employee, as the service layer sees the caller. */
const as = (email: string): Caller => ({ sub: `sub-${email}`, email, roles: ['employee'] });

const jira = buildJira();
const { tickets } = jira.services;
afterAll(jira.close);

const input = (patch = {}) => ({
  summary: 'Laptop is slow',
  description: 'Takes 10 minutes to boot',
  priority: 'medium' as const,
  idempotencyKey: newKey(),
  ...patch,
});

describe('tickets service', () => {
  it('creates a ticket with a human key, open, for the caller', async () => {
    const email = newEmail();
    const { ticket, replayed } = await tickets.create(as(email), input());
    expect(replayed).toBe(false);
    expect(ticket).toMatchObject({ reporterEmail: email, status: 'open', priority: 'medium' });
    expect(ticket.key).toMatch(/^ACME-\d+$/);
  });

  it('is idempotent: the same key twice gives the first ticket and one row', async () => {
    const email = newEmail();
    const same = input();
    const first = await tickets.create(as(email), same);
    const second = await tickets.create(as(email), same);
    expect(second).toMatchObject({ replayed: true, ticket: { id: first.ticket.id } });
    const rows = await testDb.execute(
      sql`select count(*)::int as n from jira.tickets where reporter_email = ${email}`,
    );
    expect(rows[0]?.n).toBe(1);
  });

  it('writes one row when the same call arrives many times at once', async () => {
    const email = newEmail();
    const same = input();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => tickets.create(as(email), same)),
    );
    expect(new Set(results.map((r) => r.ticket.id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
  });

  it('refuses to reuse a key for different content', async () => {
    const email = newEmail();
    const same = input();
    await tickets.create(as(email), same);
    await expect(tickets.create(as(email), { ...same, priority: 'high' })).rejects.toThrow(
      /already used for a different ticket/,
    );
  });

  it('lets two people use the same key (the key is per caller)', async () => {
    const same = input();
    const a = await tickets.create(as(newEmail()), same);
    const b = await tickets.create(as(newEmail()), same);
    expect(a.ticket.id).not.toBe(b.ticket.id);
  });

  it('lists only the caller own tickets, newest first', async () => {
    const me = newEmail();
    await tickets.create(as(me), input({ summary: 'first' }));
    await tickets.create(as(me), input({ summary: 'second' }));
    await tickets.create(as(newEmail()), input({ summary: 'someone else' }));
    const mine = await tickets.listMine(as(me));
    expect(mine.map((t) => t.summary)).toEqual(['second', 'first']);
  });

  it('is backed by a unique constraint in the database', async () => {
    const email = newEmail();
    const insert = () =>
      testDb.execute(sql`
        insert into jira.tickets (reporter_email, summary, description, priority, idempotency_key)
        values (${email}, 's', 'd', 'low', 'same-key-1234')`);
    await insert();
    await expect(insert()).rejects.toThrow();
  });
});
