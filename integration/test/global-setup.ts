import { runMigrations } from '@company-ai/mcp-kit';
import { fileURLToPath } from 'node:url';
import { TEST_DATABASE_URL } from './env.js';

const folder = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * Bring every schema the stack uses up to date: the API's tables (`public`, history in `drizzle`)
 * and each MCP server's own schema. The runs take a shared advisory lock, so they are safe next
 * to the other projects' own setups.
 */
export default async function setup(): Promise<void> {
  const databaseUrl = TEST_DATABASE_URL;
  await runMigrations({
    databaseUrl,
    migrationsFolder: folder('../../apps/api/drizzle'),
    schema: 'drizzle',
  });
  for (const server of ['hr', 'jira', 'slack']) {
    await runMigrations({
      databaseUrl,
      migrationsFolder: folder(`../../apps/mcp-${server}/drizzle`),
      schema: server,
    });
  }
}
