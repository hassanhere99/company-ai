import { randomUUID } from 'node:crypto';
import { createDb, createLogger } from '@company-ai/mcp-kit';
import { createSlackApp } from '../src/app.js';
import { TEST_DATABASE_URL } from './test-env.js';

export const TEST_TOKEN = 'test-service-token-0123456789';
export const logger = createLogger({ level: 'silent', pretty: false });

/** Direct database access for assertions about rows (the code under test never uses it). */
export const testDb = createDb(TEST_DATABASE_URL).db;

export const buildSlack = () =>
  createSlackApp({ DATABASE_URL: TEST_DATABASE_URL, MCP_SERVICE_TOKEN: TEST_TOKEN }, logger);

/** A random caller, so tests never share rows. */
export const newEmail = () => `test.${randomUUID().slice(0, 8)}@acme.test`;
export const newKey = () => `key-${randomUUID()}`;
