import {
  callerHasRole,
  ForbiddenError,
  requireCallerEmail,
  ToolError,
  type Caller,
  type Db,
} from '@company-ai/mcp-kit';
import type { EmployeesService } from '../employees/index.js';
import { createSalaryRepo } from './salary.repo.js';
import type { Salary } from './salary.types.js';

export interface SalaryService {
  /**
   * The monthly salary of `email`. Policy: hr and admin may see anyone's; everyone else only their
   * own. A refusal reads the same whether or not `email` exists, so it cannot be used to find out
   * who works here.
   */
  get(caller: Caller, email: string): Promise<Salary & { fullName: string }>;
  /** The caller's own salary. */
  getMine(caller: Caller): Promise<Salary & { fullName: string }>;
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

  async function lookup(email: string) {
    const employee = await employees.find(email);
    const salary = employee ? await repo.find(employee.email) : undefined;
    if (!employee || !salary) throw new ToolError(`No salary record exists for ${email}.`);
    return { ...salary, fullName: employee.fullName };
  }

  return {
    async get(caller, email) {
      const own = caller.email !== undefined && caller.email === email.toLowerCase();
      if (!own && !callerHasRole(caller, 'hr', 'admin')) {
        throw new ForbiddenError("Forbidden: only hr and admin may see another person's salary.");
      }
      return lookup(email);
    },
    getMine: (caller) => lookup(requireCallerEmail(caller)),
    set: (s) => repo.upsert({ ...s, employeeEmail: s.employeeEmail.toLowerCase() }),
  };
}
