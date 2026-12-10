import { text, timestamp } from 'drizzle-orm/pg-core';
import { hr } from '../../core/schema.js';

export const employees = hr.table('employees', {
  /** Lower-case work email: the key every other module uses to refer to a person. */
  email: text('email').primaryKey(),
  fullName: text('full_name').notNull(),
  title: text('title').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});
