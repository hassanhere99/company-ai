import { randomUUID } from 'node:crypto';
import { createDb, createLogger } from '@company-ai/mcp-kit';
import { startTestIssuer, type TestIssuer } from '@company-ai/oidc/testkit';
import { createHrApp } from '../src/app.js';
import type { DemoPerson } from '../src/seed.js';
import { TEST_DATABASE_URL } from './test-env.js';

export const logger = createLogger({ level: 'silent', pretty: false });

/** A brand-new person with a random email, so tests never share rows (or balances). */
export function newPerson(patch: Partial<DemoPerson> = {}): DemoPerson {
  const id = randomUUID().slice(0, 8);
  return {
    email: `test.${id}@acme.test`,
    fullName: `Test ${id}`,
    title: 'Tester',
    monthlySalary: 100_000,
    balances: { annual: 10, sick: 5, casual: 3 },
    ...patch,
  };
}

/** The HR server on the test database, with "today" pinned to 2026-12-10. */
export function buildHr(idp: Pick<TestIssuer, 'issuer' | 'jwksUrl'> = UNUSED_IDP) {
  return createHrApp(
    {
      DATABASE_URL: TEST_DATABASE_URL,
      OIDC_ISSUER: idp.issuer,
      OIDC_JWKS_URL: idp.jwksUrl,
      MCP_HR_AUDIENCE: 'mcp-hr',
    },
    logger,
    { now: () => new Date('2026-12-10T09:00:00Z') },
  );
}

/** For tests of the service layer, which never verify a token. */
const UNUSED_IDP = {
  issuer: 'http://idp.invalid/realms/acme',
  jwksUrl: 'http://idp.invalid/certs',
};

export { startTestIssuer, type TestIssuer };

/** A token as the API's token exchange hands it out: this server's audience, the person's identity. */
export const tokenFor = (
  idp: TestIssuer,
  email: string,
  roles: string[] = ['employee'],
  audience = 'mcp-hr',
) => idp.sign({ sub: `sub-${email}`, email, name: email, roles, aud: audience });

/** Direct database access for assertions about rows (the code under test never uses it). */
export const testDb = createDb(TEST_DATABASE_URL).db;

export const newKey = () => `key-${randomUUID()}`;
