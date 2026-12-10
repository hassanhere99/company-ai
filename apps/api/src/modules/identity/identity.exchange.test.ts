import { createTokenVerifier } from '@company-ai/oidc';
import {
  startTestIssuer,
  TEST_API_CLIENT_ID,
  TEST_API_CLIENT_SECRET,
  type TestIssuer,
} from '@company-ai/oidc/testkit';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTokenExchanger, TokenExchangeError } from './index.js';

let idp: TestIssuer;
let userToken: string;
beforeAll(async () => {
  idp = await startTestIssuer();
});
afterAll(() => idp.close());
beforeEach(async () => {
  idp.exchanges.length = 0;
  idp.tokenLifetimeSeconds = 300;
  idp.denyExchange = undefined;
  userToken = await idp.userToken({
    sub: `carol-${Math.random()}`,
    email: 'carol.fernandes@acme.test',
    name: 'Carol',
    roles: ['hr'],
  });
});

const exchanger = (patch: Partial<Parameters<typeof createTokenExchanger>[0]> = {}) =>
  createTokenExchanger({
    tokenUrl: idp.tokenUrl,
    clientId: TEST_API_CLIENT_ID,
    clientSecret: TEST_API_CLIENT_SECRET,
    ...patch,
  });
const verifierFor = (audience: string) =>
  createTokenVerifier({ issuer: idp.issuer, audience, jwksUrl: idp.jwksUrl });

describe('token exchange (RFC 8693)', () => {
  it('swaps the user token for one with only the server audience, keeping subject, email and roles', async () => {
    const token = await exchanger().forUser(userToken, 'mcp-hr');
    expect(token).not.toBe(userToken);
    const verified = await verifierFor('mcp-hr').verify(token);
    expect(verified).toMatchObject({ email: 'carol.fernandes@acme.test', roles: ['hr'] });
    await expect(verifierFor('company-ai-api').verify(token)).rejects.toMatchObject({
      reason: 'wrong_audience',
    });
    await expect(verifierFor('mcp-jira').verify(token)).rejects.toMatchObject({
      reason: 'wrong_audience',
    });
  });

  it('caches per (user token, audience): the second call does not touch the provider', async () => {
    const ex = exchanger();
    const first = await ex.forUser(userToken, 'mcp-hr');
    const second = await ex.forUser(userToken, 'mcp-hr');
    expect(second).toBe(first);
    expect(idp.exchanges).toHaveLength(1);

    await ex.forUser(userToken, 'mcp-jira'); // another audience: another token
    expect(idp.exchanges).toHaveLength(2);
    const other = await idp.userToken({ sub: 'someone-else', roles: ['intern'] });
    await ex.forUser(other, 'mcp-hr'); // another user: another token
    expect(idp.exchanges).toHaveLength(3);
  });

  it('shares ONE request between concurrent calls for the same pair', async () => {
    const ex = exchanger();
    const tokens = await Promise.all(
      Array.from({ length: 10 }, () => ex.forUser(userToken, 'mcp-hr')),
    );
    expect(new Set(tokens).size).toBe(1);
    expect(idp.exchanges).toHaveLength(1);
  });

  it('exchanges again shortly BEFORE the token expires, not after', async () => {
    let clock = 1_000_000;
    idp.tokenLifetimeSeconds = 60;
    const ex = exchanger({ now: () => clock, refreshSkewSeconds: 10 });
    await ex.forUser(userToken, 'mcp-hr');
    clock += 49_000; // 49 s of a 60 s token: still cached (usable until 50 s)
    await ex.forUser(userToken, 'mcp-hr');
    expect(idp.exchanges).toHaveLength(1);
    clock += 2_000; // 51 s: inside the 10 s safety margin
    await ex.forUser(userToken, 'mcp-hr');
    expect(idp.exchanges).toHaveLength(2);
  });

  it('does not cache a token that is already about to expire', async () => {
    idp.tokenLifetimeSeconds = 5; // shorter than the safety margin
    const ex = exchanger();
    await ex.forUser(userToken, 'mcp-hr');
    await ex.forUser(userToken, 'mcp-hr');
    expect(idp.exchanges).toHaveLength(2);
  });

  it('does not cache failures, and the error carries no token', async () => {
    const ex = exchanger();
    idp.denyExchange = () => true;
    const err = await ex.forUser(userToken, 'mcp-hr').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TokenExchangeError);
    expect(err).toMatchObject({ status: 403, oauthError: 'access_denied' });
    expect(String((err as Error).message)).not.toContain(userToken);
    idp.denyExchange = undefined;
    await expect(ex.forUser(userToken, 'mcp-hr')).resolves.toBeTruthy(); // asked again, not remembered
  });

  it('refuses an audience the provider does not allow, and a wrong client secret', async () => {
    await expect(exchanger().forUser(userToken, 'mcp-payroll')).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      exchanger({ clientSecret: 'wrong' }).forUser(userToken, 'mcp-hr'),
    ).rejects.toMatchObject({ status: 401, oauthError: 'invalid_client' });
  });

  it('refuses a token that is not the user token of this API (not in aud)', async () => {
    const foreign = await idp.sign({ sub: 'x', aud: 'some-other-client' });
    await expect(exchanger().forUser(foreign, 'mcp-hr')).rejects.toMatchObject({ status: 403 });
  });

  it('reports an unreachable or slow provider as an exchange error', async () => {
    await expect(
      exchanger({ tokenUrl: 'http://127.0.0.1:1/token' }).forUser(userToken, 'mcp-hr'),
    ).rejects.toThrow(/could not be reached/);
    const slow = exchanger({
      timeoutMs: 50,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    await expect(slow.forUser(userToken, 'mcp-hr')).rejects.toThrow(/did not answer in time/);
  });

  it('bounds the cache: the oldest entries go first', async () => {
    const ex = exchanger({ maxEntries: 2 });
    const tokens = await Promise.all(
      ['a', 'b', 'c'].map((s) => idp.userToken({ sub: `user-${s}`, roles: ['intern'] })),
    );
    for (const t of tokens) await ex.forUser(t, 'mcp-hr');
    idp.exchanges.length = 0;
    await ex.forUser(tokens[2] as string, 'mcp-hr'); // newest: still cached
    expect(idp.exchanges).toHaveLength(0);
    await ex.forUser(tokens[0] as string, 'mcp-hr'); // oldest: was evicted
    expect(idp.exchanges).toHaveLength(1);
  });
});

describe('the API own identity (tool discovery)', () => {
  it('gets a token per MCP audience with no user in it, and caches it', async () => {
    const ex = exchanger();
    const token = await ex.forService('mcp-hr');
    const verified = await verifierFor('mcp-hr').verify(token);
    expect(verified.sub).toBe(`service-account-${TEST_API_CLIENT_ID}`);
    expect(verified.roles).toEqual([]);
    expect(verified.email).toBeUndefined();
    await ex.forService('mcp-hr');
    await ex.forService('mcp-jira');
    // one client_credentials grant, then one exchange per audience
    expect(idp.exchanges.map((e) => e.grant)).toEqual([
      'client_credentials',
      'token-exchange',
      'token-exchange',
    ]);
  });
});
