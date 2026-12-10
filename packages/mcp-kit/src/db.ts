import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { traceClient } from './tracing.js';

export function createDb(url: string) {
  const client = postgres(url, { max: 5, onnotice: () => undefined });
  // Statements run while serving a traced MCP request become `db.query` spans (see tracing.ts).
  return { db: drizzle(traceClient(client)), close: () => client.end({ timeout: 5 }) };
}

/** One lock for every migration run in this database (the API's too), so they take turns. */
const MIGRATION_LOCK = 727_001;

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
    // Two processes starting at once (several servers, or CI jobs) must not migrate together.
    await client`select pg_advisory_lock(${MIGRATION_LOCK})`;
    await migrate(drizzle(client), {
      migrationsFolder: opts.migrationsFolder,
      migrationsSchema: opts.schema,
      migrationsTable: '__drizzle_migrations',
    });
    await client`select pg_advisory_unlock(${MIGRATION_LOCK})`;
  } finally {
    await client.end({ timeout: 5 });
  }
}
