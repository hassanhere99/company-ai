import { randomUUID } from 'node:crypto';
import { createDb, createLogger } from '@company-ai/mcp-kit';
import { createHrApp } from '../src/app.js';
import type { DemoPerson } from '../src/seed.js';
import { TEST_DATABASE_URL } from './test-env.js';

export const TEST_TOKEN = 'test-service-token-0123456789';
export const logger = createLogger({ level: 'silent', pretty: false });

/** A brand-new person with a random email, so tests never share rows (or balances). */
export function newPerson(patch: Partial<DemoPerson> = {}): DemoPerson {
  const id = randomUUID().slice(0, 8);
  return {
    email: `test.${id}@acme.test`,
    fullName: `Test ${id}`,
    title: 'Tester',
    monthlySalary: 100_000,
    balances: { annual: 10, sick: 5, casual: 3 },
    ...patch,
  };
}

/** The HR server on the test database, with "today" pinned to 2026-12-10. */
export function buildHr() {
  return createHrApp({ DATABASE_URL: TEST_DATABASE_URL, MCP_SERVICE_TOKEN: TEST_TOKEN }, logger, {
    now: () => new Date('2026-12-10T09:00:00Z'),
  });
}

/** Direct database access for assertions about rows (the code under test never uses it). */
export const testDb = createDb(TEST_DATABASE_URL).db;

export const newKey = () => `key-${randomUUID()}`;
