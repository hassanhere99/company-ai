import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  // Every module owns its tables in <module>.schema.ts, all inside the Postgres schema `jira`.
  schema: './src/modules/*/*.schema.ts',
  schemaFilter: ['jira'],
  out: './drizzle',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/company_ai',
  },
});
