import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { existsSync } from 'node:fs';

/**
 * `drizzle/` sits next to `src/` when running from source (this file is in src/core) and next to
 * `dist/` in the production bundle (the code is in dist/): take whichever exists.
 */
export const MIGRATIONS_FOLDER =
  [new URL('../../drizzle', import.meta.url), new URL('../drizzle', import.meta.url)]
    .map((url) => url.pathname)
    .find((path) => existsSync(path)) ?? new URL('../../drizzle', import.meta.url).pathname;

const MIGRATION_LOCK = 727_001;

export async function runMigrations(databaseUrl: string): Promise<void> {
  const client = postgres(databaseUrl, { max: 1, onnotice: () => undefined });
  try {
    // Shares its key with packages/mcp-kit, so the API's and the MCP servers' migrations take turns.
    await client`select pg_advisory_lock(${MIGRATION_LOCK})`;
    await migrate(drizzle(client), { migrationsFolder: MIGRATIONS_FOLDER });
    await client`select pg_advisory_unlock(${MIGRATION_LOCK})`;
  } finally {
    await client.end({ timeout: 5 });
  }
}
