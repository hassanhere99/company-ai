import { ToolError, type Db } from '@company-ai/mcp-kit';
import type { EmployeesService } from '../employees/index.js';
import { createSalaryRepo } from './salary.repo.js';
import type { Salary } from './salary.types.js';

export interface SalaryService {
  /**
   * The monthly salary of ANY employee.
   *
   * KNOWN GAP (layer 4, on purpose): this does not ask who is calling or whether they may see the
   * number. An intern can read the CEO's salary. Layer 5 fixes it where it belongs, in this
   * server, using the caller's verified token.
   */
  get(email: string): Promise<Salary & { fullName: string }>;
  /** Set a salary (demo data and tests). */
  set(salary: Salary): Promise<void>;
}

export function createSalaryService({
  db,
  employees,
}: {
  db: Db;
  employees: Pick<EmployeesService, 'find'>;
}): SalaryService {
  const repo = createSalaryRepo(db);
  return {
    async get(email) {
      const employee = await employees.find(email);
      const salary = employee ? await repo.find(employee.email) : undefined;
      if (!employee || !salary) throw new ToolError(`No salary record exists for ${email}.`);
      return { ...salary, fullName: employee.fullName };
    },
    set: (s) => repo.upsert({ ...s, employeeEmail: s.employeeEmail.toLowerCase() }),
  };
}
