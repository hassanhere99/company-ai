import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '@company-ai/mcp-kit';
import { LEAVE_TYPES, type LeaveType } from '@company-ai/contracts';
import { leaveBalances, leaveRequests } from './leave.schema.js';
import type { Balances, LeaveRequest } from './leave.types.js';

const requestColumns = {
  id: leaveRequests.id,
  employeeEmail: leaveRequests.employeeEmail,
  type: leaveRequests.type,
  startDate: leaveRequests.startDate,
  endDate: leaveRequests.endDate,
  days: leaveRequests.days,
  reason: leaveRequests.reason,
  status: leaveRequests.status,
};

/** Thrown inside the transaction so everything done so far is rolled back. */
class InsufficientBalance extends Error {
  constructor(readonly remainingDays: number) {
    super('insufficient leave balance');
  }
}

type NewRequest = Omit<LeaveRequest, 'id' | 'status'> & { idempotencyKey: string };

/** The only file that queries `hr.leave_balances` and `hr.leave_requests`. */
export function createLeaveRepo(db: Db) {
  async function findByKey(email: string, key: string): Promise<LeaveRequest | undefined> {
    const [row] = await db
      .select(requestColumns)
      .from(leaveRequests)
      .where(and(eq(leaveRequests.employeeEmail, email), eq(leaveRequests.idempotencyKey, key)));
    return row;
  }

  return {
    findByKey,

    async setBalances(email: string, balances: Balances): Promise<void> {
      for (const type of LEAVE_TYPES) {
        const remainingDays = balances[type];
        await db
          .insert(leaveBalances)
          .values({ employeeEmail: email, type, remainingDays })
          .onConflictDoUpdate({
            target: [leaveBalances.employeeEmail, leaveBalances.type],
            set: { remainingDays },
          });
      }
    },

    async getBalances(email: string): Promise<Partial<Balances>> {
      const rows = await db
        .select({ type: leaveBalances.type, remainingDays: leaveBalances.remainingDays })
        .from(leaveBalances)
        .where(eq(leaveBalances.employeeEmail, email));
      return Object.fromEntries(rows.map((r) => [r.type, r.remainingDays]));
    },

    /**
     * Insert the request and take its days off the balance in ONE transaction, or do neither.
     * - The unique (email, key) constraint decides a race between two identical calls: the loser
     *   inserts nothing and gets the winner's row back.
     * - The conditional UPDATE is the balance check: it only succeeds if enough days remain, so two
     *   concurrent requests can never overdraw the balance.
     */
    async insertAndDeduct(
      input: NewRequest,
    ): Promise<
      | { kind: 'inserted'; request: LeaveRequest; remainingDays: number }
      | { kind: 'duplicate'; request: LeaveRequest }
      | { kind: 'insufficient'; remainingDays: number }
    > {
      try {
        return await db.transaction(async (tx) => {
          const [inserted] = await tx
            .insert(leaveRequests)
            .values({ ...input })
            .onConflictDoNothing({
              target: [leaveRequests.employeeEmail, leaveRequests.idempotencyKey],
            })
            .returning(requestColumns);

          if (!inserted) {
            const [existing] = await tx
              .select(requestColumns)
              .from(leaveRequests)
              .where(
                and(
                  eq(leaveRequests.employeeEmail, input.employeeEmail),
                  eq(leaveRequests.idempotencyKey, input.idempotencyKey),
                ),
              );
            if (!existing) throw new Error('idempotency conflict without an existing row');
            return { kind: 'duplicate' as const, request: existing };
          }

          const [updated] = await tx
            .update(leaveBalances)
            .set({ remainingDays: sql`${leaveBalances.remainingDays} - ${input.days}` })
            .where(
              and(
                eq(leaveBalances.employeeEmail, input.employeeEmail),
                eq(leaveBalances.type, input.type),
                sql`${leaveBalances.remainingDays} >= ${input.days}`,
              ),
            )
            .returning({ remainingDays: leaveBalances.remainingDays });

          if (!updated) {
            const [current] = await tx
              .select({ remainingDays: leaveBalances.remainingDays })
              .from(leaveBalances)
              .where(
                and(
                  eq(leaveBalances.employeeEmail, input.employeeEmail),
                  eq(leaveBalances.type, input.type),
                ),
              );
            // Throwing rolls back the insert above: a request that took no days off must not exist.
            throw new InsufficientBalance(current?.remainingDays ?? 0);
          }
          return {
            kind: 'inserted' as const,
            request: inserted,
            remainingDays: updated.remainingDays,
          };
        });
      } catch (err) {
        if (err instanceof InsufficientBalance) {
          return { kind: 'insufficient', remainingDays: err.remainingDays };
        }
        throw err;
      }
    },

    async remainingDays(email: string, type: LeaveType): Promise<number> {
      const [row] = await db
        .select({ remainingDays: leaveBalances.remainingDays })
        .from(leaveBalances)
        .where(and(eq(leaveBalances.employeeEmail, email), eq(leaveBalances.type, type)));
      return row?.remainingDays ?? 0;
    },
  };
}

export type LeaveRepo = ReturnType<typeof createLeaveRepo>;
