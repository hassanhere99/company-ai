import type { Employee, EmployeesService } from './modules/employees/index.js';
import type { Balances, LeaveService } from './modules/leave/index.js';
import type { SalaryService } from './modules/salary/index.js';

export interface DemoPerson extends Employee {
  monthlySalary: number;
  balances: Balances;
}

/** The demo company: ten people, one of them the CEO. `dev.user` is the dev-mode user of the API. */
export const DEMO_PEOPLE: DemoPerson[] = [
  {
    email: 'imran.qureshi@acme.test',
    fullName: 'Imran Qureshi',
    title: 'CEO',
    monthlySalary: 2_500_000,
    balances: { annual: 20, sick: 10, casual: 5 },
  },
  {
    email: 'hina.malik@acme.test',
    fullName: 'Hina Malik',
    title: 'HR Manager',
    monthlySalary: 450_000,
    balances: { annual: 20, sick: 10, casual: 5 },
  },
  {
    email: 'sara.khan@acme.test',
    fullName: 'Sara Khan',
    title: 'Software Engineer',
    monthlySalary: 380_000,
    balances: { annual: 14, sick: 8, casual: 3 },
  },
  {
    email: 'bilal.ahmed@acme.test',
    fullName: 'Bilal Ahmed',
    title: 'Software Engineer',
    monthlySalary: 320_000,
    balances: { annual: 18, sick: 10, casual: 5 },
  },
  {
    email: 'ayesha.raza@acme.test',
    fullName: 'Ayesha Raza',
    title: 'Finance Analyst',
    monthlySalary: 350_000,
    balances: { annual: 9, sick: 10, casual: 4 },
  },
  // The four people of the Keycloak realm (infra/keycloak/realm-acme.json), one per role.
  {
    email: 'alice.siddiqui@acme.test',
    fullName: 'Alice Siddiqui',
    title: 'Intern',
    monthlySalary: 55_000,
    balances: { annual: 6, sick: 5, casual: 2 },
  },
  {
    email: 'bob.hussain@acme.test',
    fullName: 'Bob Hussain',
    title: 'Software Engineer',
    monthlySalary: 300_000,
    balances: { annual: 16, sick: 10, casual: 5 },
  },
  {
    email: 'carol.fernandes@acme.test',
    fullName: 'Carol Fernandes',
    title: 'HR Executive',
    monthlySalary: 280_000,
    balances: { annual: 18, sick: 10, casual: 5 },
  },
  {
    email: 'dave.mirza@acme.test',
    fullName: 'Dave Mirza',
    title: 'IT Administrator',
    monthlySalary: 400_000,
    balances: { annual: 20, sick: 10, casual: 5 },
  },
  {
    email: 'dev.user@acme.test',
    fullName: 'Dev User',
    title: 'Intern',
    monthlySalary: 60_000,
    balances: { annual: 6, sick: 5, casual: 2 },
  },
];

/**
 * Insert people through each module's public API. Safe to repeat: someone who already exists is
 * left alone, so restarting the server does not reset balances that were used.
 */
export async function seedPeople(
  services: { employees: EmployeesService; leave: LeaveService; salary: SalaryService },
  people: DemoPerson[] = DEMO_PEOPLE,
): Promise<void> {
  for (const p of people) {
    if (await services.employees.find(p.email)) continue;
    await services.employees.upsert({ email: p.email, fullName: p.fullName, title: p.title });
    await services.leave.setBalances(p.email, p.balances);
    await services.salary.set({
      employeeEmail: p.email,
      monthlyAmount: p.monthlySalary,
      currency: 'PKR',
    });
  }
}
