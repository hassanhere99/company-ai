import { runMigrations } from '../src/core/migrate.js';
import { TEST_DATABASE_URL } from './test-env.js';

/** Vitest global setup: bring company_ai_test up to date once per run, not once per test file. */
export default async function setup(): Promise<void> {
  await runMigrations(TEST_DATABASE_URL);
}
