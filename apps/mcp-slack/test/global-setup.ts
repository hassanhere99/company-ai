import { runMigrations } from '@company-ai/mcp-kit';
import { DB_SCHEMA, MIGRATIONS_FOLDER } from '../src/app.js';
import { TEST_DATABASE_URL } from './test-env.js';

/** Bring the `slack` schema of company_ai_test up to date once per run. */
export default async function setup(): Promise<void> {
  await runMigrations({
    databaseUrl: TEST_DATABASE_URL,
    migrationsFolder: MIGRATIONS_FOLDER,
    schema: DB_SCHEMA,
  });
}
