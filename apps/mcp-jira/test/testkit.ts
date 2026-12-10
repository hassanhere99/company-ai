import { randomUUID } from 'node:crypto';
import { createDb, createLogger } from '@company-ai/mcp-kit';
import { startTestIssuer, type TestIssuer } from '@company-ai/oidc/testkit';
import { createJiraApp } from '../src/app.js';
import { TEST_DATABASE_URL } from './test-env.js';

export const logger = createLogger({ level: 'silent', pretty: false });

/** Direct database access for assertions about rows (the code under test never uses it). */
export const testDb = createDb(TEST_DATABASE_URL).db;

/** For tests of the service layer, which never verify a token. */
const UNUSED_IDP = {
  issuer: 'http://idp.invalid/realms/acme',
  jwksUrl: 'http://idp.invalid/certs',
};

export { startTestIssuer, type TestIssuer };

/** The Jira server on the test database, trusting tokens from `idp` (a test OpenID provider). */
export const buildJira = (idp: Pick<TestIssuer, 'issuer' | 'jwksUrl'> = UNUSED_IDP) =>
  createJiraApp(
    {
      DATABASE_URL: TEST_DATABASE_URL,
      OIDC_ISSUER: idp.issuer,
      OIDC_JWKS_URL: idp.jwksUrl,
      MCP_JIRA_AUDIENCE: 'mcp-jira',
    },
    logger,
  );

/** A token as the API's token exchange hands it out: this server's audience, the person's identity. */
export const tokenFor = (
  idp: TestIssuer,
  email: string,
  roles: string[] = ['employee'],
  audience = 'mcp-jira',
) => idp.sign({ sub: `sub-${email}`, email, name: email, roles, aud: audience });

/** A random caller, so tests never share rows. */
export const newEmail = () => `test.${randomUUID().slice(0, 8)}@acme.test`;
export const newKey = () => `key-${randomUUID()}`;
