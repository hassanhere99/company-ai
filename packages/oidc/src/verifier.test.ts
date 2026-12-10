import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityProviderUnavailableError,
  TokenRejectedError,
  createTokenVerifier,
} from './index.js';
import { startTestIssuer, type TestIssuer } from './testkit.js';

let idp: TestIssuer;
const verifierFor = (audience = 'company-ai-api') =>
  createTokenVerifier({ issuer: idp.issuer, audience, jwksUrl: idp.jwksUrl });

beforeAll(async () => {
  idp = await startTestIssuer();
});
afterAll(() => idp.close());

const alice = {
  sub: 'alice-sub',
  email: 'Alice.Siddiqui@Acme.test',
  name: 'Alice Siddiqui',
  roles: ['intern', 'default-roles-acme', 'offline_access', 'superuser'],
};

describe('createTokenVerifier: a good token', () => {
  it('returns the subject, a lower-cased email and ONLY the roles Acme knows', async () => {
    const verified = await verifierFor().verify(await idp.userToken(alice));
    expect(verified).toMatchObject({
      sub: 'alice-sub',
      email: 'alice.siddiqui@acme.test',
      name: 'Alice Siddiqui',
      roles: ['intern'],
    });
  });

  it('gives no roles when the claim is missing or not a list (least privilege)', async () => {
    const none = await verifierFor().verify(await idp.userToken({ sub: 's1' }));
    const odd = await verifierFor().verify(await idp.userToken({ sub: 's2', roles: 'admin' }));
    expect(none.roles).toEqual([]);
    expect(odd.roles).toEqual([]);
  });

  it('ignores an email that is not an email', async () => {
    const verified = await verifierFor().verify(await idp.userToken({ sub: 's3', email: 'nope' }));
    expect(verified.email).toBeUndefined();
  });

  it('accepts a token that expired 20 s ago (30 s of clock skew) but not one 60 s ago', async () => {
    const verifier = verifierFor();
    await expect(
      verifier.verify(await idp.userToken(alice, { expiresInSeconds: -20 })),
    ).resolves.toBeDefined();
    await expect(
      verifier.verify(await idp.userToken(alice, { expiresInSeconds: -60 })),
    ).rejects.toMatchObject({ reason: 'expired' });
  });
});

describe('createTokenVerifier: every bad token is rejected', () => {
  const expectedReason: Record<string, string> = {
    expired: 'expired',
    'wrong audience': 'wrong_audience',
    'wrong issuer': 'wrong_issuer',
    'not valid yet': 'not_yet_valid',
    'alg none': 'bad_algorithm',
    'HS256 signed with the public key': 'bad_algorithm',
    'unknown kid': 'unknown_key',
    'signed by another key, same kid': 'bad_signature',
    'tampered payload': 'bad_signature',
    'not a jwt': 'malformed',
  };

  it.each(Object.keys(expectedReason))('rejects: %s', async (name) => {
    const tokens = await idp.badTokens(alice, 'company-ai-api');
    const token = tokens[name];
    if (!token) throw new Error(`no such bad token: ${name}`);
    const err = await verifierFor()
      .verify(token)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TokenRejectedError);
    expect((err as TokenRejectedError).reason).toBe(expectedReason[name]);
  });

  it('covers every bad token the issuer can make (nothing is silently untested)', async () => {
    const names = Object.keys(await idp.badTokens(alice, 'company-ai-api')).sort();
    expect(names).toEqual(Object.keys(expectedReason).sort());
  });

  it('rejects a token without a subject', async () => {
    const token = await idp.sign({ sub: '' });
    await expect(verifierFor().verify(token)).rejects.toBeInstanceOf(TokenRejectedError);
  });

  it('rejects a token meant for another service (no passthrough): audience is checked per verifier', async () => {
    const forApi = await idp.userToken(alice);
    await expect(verifierFor('mcp-hr').verify(forApi)).rejects.toMatchObject({
      reason: 'wrong_audience',
    });
  });
});

describe('createTokenVerifier: the identity provider is not reachable', () => {
  it('says so (503 material), instead of calling the token bad', async () => {
    const lost = createTokenVerifier({
      issuer: idp.issuer,
      audience: 'company-ai-api',
      jwksUrl: 'http://127.0.0.1:1/certs',
      jwksTimeoutMs: 500,
    });
    await expect(lost.verify(await idp.userToken(alice))).rejects.toBeInstanceOf(
      IdentityProviderUnavailableError,
    );
  });
});

describe('createTokenVerifier: the subject', () => {
  it.each([['a b'], ['line\nbreak'], ['x'.repeat(257)], ['ünïcode']])(
    'rejects a subject that is not short printable ASCII: %j',
    async (sub) => {
      await expect(verifierFor().verify(await idp.userToken({ sub }))).rejects.toMatchObject({
        reason: 'bad_claims',
      });
    },
  );
});
