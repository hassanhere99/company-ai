import { check, integer, text, timestamp } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { hr } from '../../core/schema.js';

export const salaries = hr.table(
  'salaries',
  {
    employeeEmail: text('employee_email').primaryKey(),
    /** Gross monthly pay in whole currency units. */
    monthlyAmount: integer('monthly_amount').notNull(),
    currency: text('currency').notNull().default('PKR'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('salaries_positive', sql`${t.monthlyAmount} > 0`)],
);
