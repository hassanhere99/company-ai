import { eq } from 'drizzle-orm';
import type { Db } from '@company-ai/mcp-kit';
import { employees } from './employees.schema.js';
import type { Employee } from './employees.types.js';

/** The only file that queries `hr.employees`. */
export function createEmployeesRepo(db: Db) {
  return {
    async upsert(e: Employee): Promise<void> {
      await db
        .insert(employees)
        .values(e)
        .onConflictDoUpdate({
          target: employees.email,
          set: { fullName: e.fullName, title: e.title },
        });
    },
    async find(email: string): Promise<Employee | undefined> {
      const [row] = await db
        .select({ email: employees.email, fullName: employees.fullName, title: employees.title })
        .from(employees)
        .where(eq(employees.email, email));
      return row;
    },
  };
}
