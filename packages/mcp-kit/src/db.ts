import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

export function createDb(url: string) {
  const client = postgres(url, { max: 5, onnotice: () => undefined });
  return { db: drizzle(client), close: () => client.end({ timeout: 5 }) };
}

export type Db = ReturnType<typeof createDb>['db'];

/**
 * Apply a server's migrations. Each server keeps its history table INSIDE its own Postgres schema
 * (`hr.__drizzle_migrations`), so the servers and the API never share a migration history.
 */
export async function runMigrations(opts: {
  databaseUrl: string;
  migrationsFolder: string;
  schema: string;
}): Promise<void> {
  const client = postgres(opts.databaseUrl, { max: 1, onnotice: () => undefined });
  try {
    await migrate(drizzle(client), {
      migrationsFolder: opts.migrationsFolder,
      migrationsSchema: opts.schema,
      migrationsTable: '__drizzle_migrations',
    });
  } finally {
    await client.end({ timeout: 5 });
  }
}
