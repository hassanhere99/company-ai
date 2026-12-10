import type { Db } from '@company-ai/mcp-kit';
import { createEmployeesRepo } from './employees.repo.js';
import type { Employee } from './employees.types.js';

export interface EmployeesService {
  /** Create or update a person (used to seed demo data). */
  upsert(employee: Employee): Promise<void>;
  find(email: string): Promise<Employee | undefined>;
}

export function createEmployeesService({ db }: { db: Db }): EmployeesService {
  const repo = createEmployeesRepo(db);
  return {
    upsert: (e) => repo.upsert({ ...e, email: e.email.toLowerCase() }),
    find: (email) => repo.find(email.toLowerCase()),
  };
}
