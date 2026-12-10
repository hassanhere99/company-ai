import { runMigrations } from './migrate.js';

/**
 * `pnpm db:migrate` and, in the production image, `node dist/migrate.js` (run before the API starts).
 * It needs only the database URL, so a deploy step does not have to carry the rest of the API's settings.
 */
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl || !/^postgres(ql)?:\/\//.test(databaseUrl)) {
  console.error('DATABASE_URL is required and must start with postgres:// or postgresql://');
  process.exit(1);
}

await runMigrations(databaseUrl);
console.log('migrations applied');
