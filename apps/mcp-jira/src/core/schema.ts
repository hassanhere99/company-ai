import { pgSchema } from 'drizzle-orm/pg-core';

/** Every table of this server lives in the Postgres schema `jira`, so ownership shows in the database. */
export const jira = pgSchema('jira');
