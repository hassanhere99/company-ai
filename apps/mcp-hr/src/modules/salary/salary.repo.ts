import { eq } from 'drizzle-orm';
import type { Db } from '@company-ai/mcp-kit';
import { salaries } from './salary.schema.js';
import type { Salary } from './salary.types.js';

/** The only file that queries `hr.salaries`. */
export function createSalaryRepo(db: Db) {
  return {
    async find(email: string): Promise<Salary | undefined> {
      const [row] = await db
        .select({
          employeeEmail: salaries.employeeEmail,
          monthlyAmount: salaries.monthlyAmount,
          currency: salaries.currency,
        })
        .from(salaries)
        .where(eq(salaries.employeeEmail, email));
      return row;
    },
    async upsert(s: Salary): Promise<void> {
      await db
        .insert(salaries)
        .values(s)
        .onConflictDoUpdate({
          target: salaries.employeeEmail,
          set: { monthlyAmount: s.monthlyAmount, currency: s.currency, updatedAt: new Date() },
        });
    },
  };
}
