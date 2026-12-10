import type { ApplyLeaveInput } from '@company-ai/contracts';
import {
  ForbiddenError,
  requireCallerEmail,
  ToolError,
  type Caller,
  type Db,
} from '@company-ai/mcp-kit';
import type { EmployeesService } from '../employees/index.js';
import { createLeaveRepo } from './leave.repo.js';
import type { AppliedLeave, Balances } from './leave.types.js';

/** Casual leave may be taken at most this many days at a time (docs: Leave Policy). */
const MAX_CASUAL_DAYS_AT_A_TIME = 2;

export interface LeaveService {
  /** Remaining days per leave type for the caller. There is no way to ask for anyone else's. */
  balance(caller: Caller): Promise<{ employeeEmail: string; fullName: string; balances: Balances }>;
  /**
   * File a leave request for the caller, and only for the caller. Business rules are enforced here, not only by the tool schema:
   * a real date range, not in the past, at least one working day, within the balance.
   * Calling again with the same idempotency key returns the first result and writes nothing.
   */
  apply(caller: Caller, input: ApplyLeaveInput): Promise<AppliedLeave>;
  /** Set a person's balances (demo data and tests). */
  setBalances(email: string, balances: Balances): Promise<void>;
}

export interface LeaveServiceDeps {
  db: Db;
  employees: Pick<EmployeesService, 'find'>;
  /** Injected so tests can pin "today". */
  now?: () => Date;
}

/** Monday to Friday days from `start` to `end`, both included. Dates are YYYY-MM-DD. */
export function countWorkingDays(start: string, end: string): number {
  let days = 0;
  const last = Date.parse(`${end}T00:00:00Z`);
  for (let t = Date.parse(`${start}T00:00:00Z`); t <= last; t += 86_400_000) {
    const weekday = new Date(t).getUTCDay();
    if (weekday !== 0 && weekday !== 6) days++;
  }
  return days;
}

export function createLeaveService({
  db,
  employees,
  now = () => new Date(),
}: LeaveServiceDeps): LeaveService {
  const repo = createLeaveRepo(db);

  /** Policy: leave is self-service. A token with no known role is not an employee. */
  async function requireEmployee(caller: Caller) {
    const email = requireCallerEmail(caller);
    if (caller.roles.length === 0)
      throw new ForbiddenError('Forbidden: no role in the access token.');
    const employee = await employees.find(email);
    if (!employee) throw new ToolError(`No employee record exists for ${email}.`);
    return employee;
  }

  return {
    async balance(caller) {
      const employee = await requireEmployee(caller);
      const stored = await repo.getBalances(employee.email);
      return {
        employeeEmail: employee.email,
        fullName: employee.fullName,
        balances: {
          annual: stored.annual ?? 0,
          sick: stored.sick ?? 0,
          casual: stored.casual ?? 0,
        },
      };
    },

    async apply(caller, input) {
      const employee = await requireEmployee(caller);

      // A repeated key comes first, before the date rules: a retry must get the original answer
      // even if "today" has moved on since.
      const previous = await repo.findByKey(employee.email, input.idempotencyKey);
      if (previous)
        return replay(previous, input, await repo.remainingDays(employee.email, previous.type));

      if (input.endDate < input.startDate) {
        throw new ToolError('endDate must not be before startDate.');
      }
      const today = now().toISOString().slice(0, 10);
      if (input.startDate < today) {
        throw new ToolError(`startDate ${input.startDate} is in the past (today is ${today}).`);
      }
      const days = countWorkingDays(input.startDate, input.endDate);
      if (days === 0) {
        throw new ToolError(
          'The dates contain no working days (Monday to Friday); nothing to apply.',
        );
      }
      if (input.type === 'casual' && days > MAX_CASUAL_DAYS_AT_A_TIME) {
        throw new ToolError(
          `Casual leave is limited to ${MAX_CASUAL_DAYS_AT_A_TIME} days at a time; this request is ${days} working days.`,
        );
      }

      const result = await repo.insertAndDeduct({
        employeeEmail: employee.email,
        type: input.type,
        startDate: input.startDate,
        endDate: input.endDate,
        days,
        reason: input.reason,
        idempotencyKey: input.idempotencyKey,
      });
      switch (result.kind) {
        case 'inserted':
          return { request: result.request, remainingDays: result.remainingDays, replayed: false };
        case 'duplicate':
          // Lost a race against an identical call that committed first.
          return replay(
            result.request,
            input,
            await repo.remainingDays(employee.email, input.type),
          );
        case 'insufficient':
          throw new ToolError(
            `Not enough ${input.type} leave: ${days} working day(s) requested, ${result.remainingDays} remaining.`,
          );
      }
    },

    async setBalances(email, balances) {
      await repo.setBalances(email.toLowerCase(), balances);
    },
  };
}

/**
 * The first result for a key. Reusing a key for a DIFFERENT request is a client bug, and quietly
 * returning the old result would hide it.
 */
function replay(
  previous: AppliedLeave['request'],
  input: ApplyLeaveInput,
  remainingDays: number,
): AppliedLeave {
  const same =
    previous.startDate === input.startDate &&
    previous.endDate === input.endDate &&
    previous.type === input.type &&
    previous.reason === input.reason;
  if (!same)
    throw new ToolError('This idempotencyKey was already used for a different leave request.');
  return { request: previous, remainingDays, replayed: true };
}
