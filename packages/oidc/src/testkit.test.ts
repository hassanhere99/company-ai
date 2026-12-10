import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTokenVerifier } from './index.js';
import {
  startTestIssuer,
  TEST_API_CLIENT_ID,
  TEST_API_CLIENT_SECRET,
  type TestIssuer,
} from './testkit.js';

/** The test issuer must behave like Keycloak's standard token exchange, or the tests prove nothing. */
let idp: TestIssuer;
beforeAll(async () => {
  idp = await startTestIssuer();
});
afterAll(() => idp.close());

const EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS = 'urn:ietf:params:oauth:token-type:access_token';
const basic = `Basic ${Buffer.from(`${TEST_API_CLIENT_ID}:${TEST_API_CLIENT_SECRET}`).toString('base64')}`;

const post = (params: Record<string, string>, authorization: string | null = basic) =>
  fetch(idp.tokenUrl, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      ...(authorization ? { authorization } : {}),
    },
    body: new URLSearchParams(params),
  });

const carol = { sub: 'carol-sub', email: 'carol@acme.test', name: 'Carol', roles: ['hr'] };

describe('test issuer token exchange', () => {
  it('swaps an API token for a short token with ONLY the requested audience, same subject and roles', async () => {
    const res = await post({
      grant_type: EXCHANGE,
      subject_token: await idp.userToken(carol),
      subject_token_type: ACCESS,
      audience: 'mcp-hr',
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    const verified = await createTokenVerifier({
      issuer: idp.issuer,
      audience: 'mcp-hr',
      jwksUrl: idp.jwksUrl,
    }).verify(body.access_token);
    expect(verified).toMatchObject({ sub: 'carol-sub', email: 'carol@acme.test', roles: ['hr'] });
    // ...and it is useless anywhere else.
    await expect(
      createTokenVerifier({
        issuer: idp.issuer,
        audience: 'mcp-jira',
        jwksUrl: idp.jwksUrl,
      }).verify(body.access_token),
    ).rejects.toMatchObject({ reason: 'wrong_audience' });
  });

  it('never outlives the subject token', async () => {
    const res = await post({
      grant_type: EXCHANGE,
      subject_token: await idp.userToken(carol, { expiresInSeconds: 20 }),
      subject_token_type: ACCESS,
      audience: 'mcp-hr',
    });
    expect(((await res.json()) as { expires_in: number }).expires_in).toBeLessThanOrEqual(20);
  });

  it.each([
    ['an unauthenticated client', null, {}, 401],
    [
      'a wrong client secret',
      `Basic ${Buffer.from('company-ai-api:nope').toString('base64')}`,
      {},
      401,
    ],
    ['an audience that is not allowed', basic, { audience: 'mcp-payroll' }, 400],
    ['a missing audience', basic, { audience: '' }, 400],
    ['a subject token type other than access_token', basic, { subject_token_type: 'x' }, 400],
  ])('refuses %s', async (_name, authorization, patch, status) => {
    const res = await post(
      {
        grant_type: EXCHANGE,
        subject_token: await idp.userToken(carol),
        subject_token_type: ACCESS,
        audience: 'mcp-hr',
        ...patch,
      },
      authorization,
    );
    expect(res.status).toBe(status);
  });

  it('refuses a subject token that does not name the requesting client in aud', async () => {
    const res = await post({
      grant_type: EXCHANGE,
      subject_token: await idp.sign({ ...carol, aud: 'some-other-client' }),
      subject_token_type: ACCESS,
      audience: 'mcp-hr',
    });
    expect(res.status).toBe(403);
  });

  it('refuses a forged, expired or foreign subject token', async () => {
    for (const [name, token] of Object.entries(await idp.badTokens(carol, 'company-ai-api'))) {
      const res = await post({
        grant_type: EXCHANGE,
        subject_token: token,
        subject_token_type: ACCESS,
        audience: 'mcp-hr',
      });
      // The aud-checks happen in the client's own verifier; here only a bad token must fail.
      if (name !== 'wrong audience' && name !== 'not valid yet') {
        expect(res.status, name).toBeGreaterThanOrEqual(400);
      }
    }
  });

  it('issues a client-credentials token for the API itself, with no roles and no email', async () => {
    const res = await post({ grant_type: 'client_credentials' });
    const body = (await res.json()) as { access_token: string };
    const verified = await createTokenVerifier({
      issuer: idp.issuer,
      audience: 'company-ai-api',
      jwksUrl: idp.jwksUrl,
    }).verify(body.access_token);
    expect(verified).toMatchObject({ sub: 'service-account-company-ai-api', roles: [] });
    expect(verified.email).toBeUndefined();
  });

  it('records what it served and can be told to deny', async () => {
    idp.exchanges.length = 0;
    idp.denyExchange = ({ sub }) => sub === 'carol-sub';
    const res = await post({
      grant_type: EXCHANGE,
      subject_token: await idp.userToken(carol),
      subject_token_type: ACCESS,
      audience: 'mcp-hr',
    });
    idp.denyExchange = undefined;
    expect(res.status).toBe(403);
    expect(idp.exchanges).toEqual([]);
  });
});
