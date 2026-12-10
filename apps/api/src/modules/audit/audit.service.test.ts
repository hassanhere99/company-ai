import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL } from '../../../test/test-env.js';
import { createDb } from '../../core/db.js';
import { createLogger } from '../../core/logger.js';
import { createAuditService } from './index.js';

const { db, close } = createDb(TEST_DATABASE_URL);
const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const audit = createAuditService({ db, logger });
afterAll(close);

const entry = (userSub: string, patch = {}) => ({
  userSub,
  userRoles: ['intern'],
  tool: 'hr.get_salary',
  args: { employeeEmail: 'imran.qureshi@acme.test' },
  decision: 'denied' as const,
  decidedBy: 'api' as const,
  reason: 'role_not_allowed',
  requestId: randomUUID(),
  ...patch,
});

describe('audit service', () => {
  it('records who asked for which tool with which outcome, and where it was decided', async () => {
    const sub = `u-${randomUUID()}`;
    const e = entry(sub);
    await audit.record(e);
    const [row] = await audit.listByUser(sub);
    expect(row).toMatchObject({
      userSub: sub,
      userRoles: ['intern'],
      tool: 'hr.get_salary',
      args: { employeeEmail: 'imran.qureshi@acme.test' },
      decision: 'denied',
      decidedBy: 'api',
      reason: 'role_not_allowed',
      requestId: e.requestId,
    });
    expect(row?.at).toBeInstanceOf(Date);
  });

  it('lists a person newest first and only their own rows', async () => {
    const [a, b] = [`u-${randomUUID()}`, `u-${randomUUID()}`];
    await audit.record(
      entry(a, { tool: 'hr.get_leave_balance', decision: 'allowed', reason: undefined }),
    );
    await audit.record(entry(a, { tool: 'jira.create_ticket' }));
    await audit.record(entry(b));
    const rows = await audit.listByUser(a);
    expect(rows.map((r) => r.tool)).toEqual(['jira.create_ticket', 'hr.get_leave_balance']);
    expect(rows.every((r) => r.userSub === a)).toBe(true);
    expect(rows[1]?.reason).toBeNull();
  });

  it('redacts sensitive arguments before they are stored', async () => {
    const sub = `u-${randomUUID()}`;
    await audit.record(
      entry(sub, {
        tool: 'slack.post_message',
        args: {
          channel: '#general',
          text: 'my password is hunter2',
          apiKey: 'abc',
          nested: { reason: 'family wedding', token: 'x' },
        },
      }),
    );
    const [row] = await audit.listByUser(sub);
    expect(row?.args).toEqual({
      channel: '#general',
      text: '[redacted: 22 chars]',
      apiKey: '[redacted]',
      nested: { reason: '[redacted: 14 chars]', token: '[redacted]' },
    });
    expect(JSON.stringify(row)).not.toContain('hunter2');
  });

  it('refuses a decision the table does not know about (check constraint) without throwing', async () => {
    const sub = `u-${randomUUID()}`;
    // Deliberately outside the type, to see the database refuse it.
    await expect(audit.record(entry(sub, { decision: 'maybe' as never }))).resolves.toBeUndefined();
    expect(await audit.listByUser(sub)).toEqual([]);
  });
});

describe('audit_log is append-only', () => {
  const sub = `u-${randomUUID()}`;

  /** drizzle wraps the driver error; the trigger's message is on `cause`. */
  const refused = async (query: Promise<unknown>) => {
    const err = await query.then(
      () => undefined,
      (e: unknown) => e as { cause?: { message?: string } },
    );
    expect(err?.cause?.message).toMatch(/append-only/);
  };

  it('the database refuses UPDATE, DELETE and TRUNCATE, even for the owner', async () => {
    await audit.record(entry(sub));
    await refused(
      db.execute(sql`update audit_log set decision = 'allowed' where user_sub = ${sub}`),
    );
    await refused(db.execute(sql`delete from audit_log where user_sub = ${sub}`));
    await refused(db.execute(sql`truncate audit_log`));
    expect(await audit.listByUser(sub)).toHaveLength(1);
  });

  it('the service exposes no way to change or remove a row', () => {
    expect(Object.keys(audit).sort()).toEqual(['listByTrace', 'listByUser', 'record']);
  });
});

describe('trace id', () => {
  it('stores the trace id and lists the decisions of one trace in order', async () => {
    const traceId = randomUUID().replaceAll('-', '');
    const sub = `u-${randomUUID()}`;
    await audit.record(entry(sub, { traceId, tool: 'guardrail.input', decision: 'allowed' }));
    await audit.record(entry(sub, { traceId }));
    await audit.record(entry(sub, { traceId: randomUUID().replaceAll('-', '') }));
    const rows = await audit.listByTrace(traceId);
    expect(rows.map((r) => r.tool)).toEqual(['guardrail.input', 'hr.get_salary']);
    expect(rows.every((r) => r.traceId === traceId)).toBe(true);
    expect((await audit.listByUser(sub)).filter((r) => r.traceId === null)).toHaveLength(0);
  });

  it('stays append-only: adding a column did not open a way to change a row', async () => {
    const traceId = randomUUID().replaceAll('-', '');
    await audit.record(entry(`u-${randomUUID()}`, { traceId }));
    await expect(
      db.execute(sql`update audit_log set trace_id = null where trace_id = ${traceId}`),
    ).rejects.toThrow();
  });
});
