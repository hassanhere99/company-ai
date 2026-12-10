import { sql } from 'drizzle-orm';
import {
  check,
  date,
  integer,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { LEAVE_TYPES } from '@company-ai/contracts';
import { hr } from '../../core/schema.js';

/** Days left per person and leave type. */
export const leaveBalances = hr.table(
  'leave_balances',
  {
    employeeEmail: text('employee_email').notNull(),
    type: text('type', { enum: LEAVE_TYPES }).notNull(),
    remainingDays: integer('remaining_days').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.employeeEmail, t.type] }),
    // The database refuses a negative balance even if a code path forgets to check.
    check('leave_balances_non_negative', sql`${t.remainingDays} >= 0`),
  ],
);

export const leaveRequests = hr.table(
  'leave_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    employeeEmail: text('employee_email').notNull(),
    type: text('type', { enum: LEAVE_TYPES }).notNull(),
    startDate: date('start_date', { mode: 'string' }).notNull(),
    endDate: date('end_date', { mode: 'string' }).notNull(),
    /** Working days (Mon-Fri) in the range; this is what was taken off the balance. */
    days: integer('days').notNull(),
    reason: text('reason').notNull(),
    status: text('status').notNull().default('pending'),
    /** Makes the write idempotent: the same key from the same person can insert only once. */
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('leave_requests_idempotency_key_uq').on(t.employeeEmail, t.idempotencyKey),
    check('leave_requests_dates_ordered', sql`${t.endDate} >= ${t.startDate}`),
    check('leave_requests_days_positive', sql`${t.days} > 0`),
  ],
);
