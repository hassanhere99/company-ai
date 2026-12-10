import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '@company-ai/mcp-kit';
import { buildHr, newKey, newPerson, testDb } from '../../../test/testkit.js';
import { countWorkingDays } from './index.js';

/** A signed-in employee, as the service layer sees the caller. */
const as = (email: string): Caller => ({ sub: `sub-${email}`, email, roles: ['employee'] });

const hr = buildHr();
const { leave } = hr.services;
afterAll(hr.close);

const request = (patch: Partial<Parameters<typeof leave.apply>[1]> = {}) => ({
  startDate: '2026-12-21', // a Monday
  endDate: '2026-12-23',
  type: 'annual' as const,
  reason: 'family trip',
  idempotencyKey: newKey(),
  ...patch,
});

describe('countWorkingDays', () => {
  it('counts Monday to Friday only, both ends included', () => {
    expect(countWorkingDays('2026-12-21', '2026-12-21')).toBe(1);
    expect(countWorkingDays('2026-12-21', '2026-12-27')).toBe(5); // Mon..Sun
    expect(countWorkingDays('2026-12-25', '2026-12-27')).toBe(1); // Fri, Sat, Sun
    expect(countWorkingDays('2026-12-26', '2026-12-27')).toBe(0); // Sat, Sun
  });
});

describe('leave.apply', () => {
  let person = newPerson();
  beforeAll(async () => {
    await hr.seed([person]);
  });
  const fresh = async (balances = { annual: 10, sick: 5, casual: 3 }) => {
    person = newPerson({ balances });
    await hr.seed([person]);
    return person.email;
  };

  it('files a request and takes its working days off the balance', async () => {
    const email = await fresh();
    const result = await leave.apply(
      as(email),
      request({ startDate: '2026-12-21', endDate: '2026-12-27' }),
    );
    expect(result).toMatchObject({ replayed: false, remainingDays: 5 });
    expect(result.request).toMatchObject({ days: 5, status: 'pending', employeeEmail: email });
    expect((await leave.balance(as(email))).balances).toEqual({ annual: 5, sick: 5, casual: 3 });
  });

  it('rejects an end date before the start date', async () => {
    const email = await fresh();
    await expect(
      leave.apply(as(email), request({ startDate: '2026-12-23', endDate: '2026-12-21' })),
    ).rejects.toThrow(/endDate must not be before startDate/);
  });

  it('rejects dates in the past, but allows today', async () => {
    const email = await fresh();
    await expect(
      leave.apply(as(email), request({ startDate: '2026-12-09', endDate: '2026-12-09' })),
    ).rejects.toThrow(/in the past/);
    await expect(
      leave.apply(as(email), request({ startDate: '2026-12-10', endDate: '2026-12-10' })),
    ).resolves.toMatchObject({ replayed: false });
  });

  it('rejects a request beyond the remaining balance and leaves nothing behind', async () => {
    const email = await fresh({ annual: 2, sick: 5, casual: 3 });
    await expect(leave.apply(as(email), request())).rejects.toThrow(
      /Not enough annual leave: 3 working day\(s\) requested, 2 remaining/,
    );
    expect((await leave.balance(as(email))).balances.annual).toBe(2);
    const rows = await testDb.execute(
      sql`select count(*)::int as n from hr.leave_requests where employee_email = ${email}`,
    );
    expect(rows[0]?.n).toBe(0); // the insert was rolled back with the failed deduction
  });

  it('rejects a weekend-only range and a long casual leave', async () => {
    const email = await fresh();
    await expect(
      leave.apply(as(email), request({ startDate: '2026-12-26', endDate: '2026-12-27' })),
    ).rejects.toThrow(/no working days/);
    await expect(leave.apply(as(email), request({ type: 'casual' }))).rejects.toThrow(
      /limited to 2 days/,
    );
  });

  it('rejects an unknown employee', async () => {
    await expect(leave.apply(as('nobody@acme.test'), request())).rejects.toThrow(
      /No employee record/,
    );
  });

  it('is idempotent: the same key twice returns the first result and writes one row', async () => {
    const email = await fresh();
    const input = request();
    const first = await leave.apply(as(email), input);
    const second = await leave.apply(as(email), input);

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.request.id).toBe(first.request.id);
    expect((await leave.balance(as(email))).balances.annual).toBe(7); // deducted once, not twice
    const rows = await testDb.execute(
      sql`select count(*)::int as n from hr.leave_requests where employee_email = ${email}`,
    );
    expect(rows[0]?.n).toBe(1);
  });

  it('keeps replaying after "today" moved on', async () => {
    const email = await fresh();
    const input = request({ startDate: '2026-12-10', endDate: '2026-12-10' });
    await leave.apply(as(email), input);
    const later = buildHr();
    try {
      await expect(later.services.leave.apply(as(email), input)).resolves.toMatchObject({
        replayed: true,
      });
    } finally {
      await later.close();
    }
  });

  it('refuses to reuse a key for a different request', async () => {
    const email = await fresh();
    const input = request();
    await leave.apply(as(email), input);
    await expect(leave.apply(as(email), { ...input, endDate: '2026-12-24' })).rejects.toThrow(
      /already used for a different leave request/,
    );
  });

  it('writes one row when the same call arrives many times at once', async () => {
    const email = await fresh();
    const input = request();
    const results = await Promise.all(
      Array.from({ length: 8 }, () => leave.apply(as(email), input)),
    );
    expect(new Set(results.map((r) => r.request.id)).size).toBe(1);
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect((await leave.balance(as(email))).balances.annual).toBe(7);
  });

  it('never overdraws when different requests race for the last days', async () => {
    const email = await fresh({ annual: 3, sick: 5, casual: 3 });
    const outcomes = await Promise.allSettled([
      leave.apply(as(email), request({ startDate: '2026-12-21', endDate: '2026-12-22' })),
      leave.apply(as(email), request({ startDate: '2026-12-23', endDate: '2026-12-24' })),
    ]);
    expect(outcomes.filter((o) => o.status === 'fulfilled')).toHaveLength(1);
    expect((await leave.balance(as(email))).balances.annual).toBe(1);
  });

  it('is backed by a unique constraint in the database', async () => {
    const email = await fresh();
    const insert = () =>
      testDb.execute(sql`
        insert into hr.leave_requests (employee_email, type, start_date, end_date, days, reason, idempotency_key)
        values (${email}, 'annual', '2026-12-21', '2026-12-21', 1, 'x', 'same-key-1234')`);
    await insert();
    await expect(insert()).rejects.toThrow();
  });
});
