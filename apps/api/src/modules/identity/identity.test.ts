import { startTestIssuer, type TestIssuer } from '@company-ai/oidc/testkit';
import { createTokenVerifier } from '@company-ai/oidc';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHttpApp } from '../../core/http.js';
import { createLogger } from '../../core/logger.js';
import { createDevIdentity, createOidcIdentity, getCurrentUser } from './index.js';

const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });

describe('dev identity', () => {
  it('makes the configured dev user available through getCurrentUser, with no token', async () => {
    const app = createHttpApp(logger);
    app.use(
      createDevIdentity({
        devUserId: 'alice',
        devUserName: 'Alice Khan',
        devUserEmail: 'alice.khan@acme.test',
        devUserRoles: ['employee'],
      }),
    );
    app.get('/me', (c) => c.json(getCurrentUser(c)));
    const res = await app.request('/me');
    expect(await res.json()).toEqual({
      id: 'alice',
      name: 'Alice Khan',
      email: 'alice.khan@acme.test',
      roles: ['employee'],
      token: '',
    });
  });

  it('answers 401 when no identity middleware ran', async () => {
    const app = createHttpApp(logger);
    app.get('/me', (c) => c.json(getCurrentUser(c)));
    expect((await app.request('/me')).status).toBe(401);
  });
});

describe('OIDC identity', () => {
  let idp: TestIssuer;
  const verifier = () =>
    createTokenVerifier({
      issuer: idp.issuer,
      audience: 'company-ai-api',
      jwksUrl: idp.jwksUrl,
      jwksTimeoutMs: 500,
    });
  const appWith = (v = verifier()) => {
    const app = createHttpApp(logger);
    app.use(createOidcIdentity({ verifier: v }));
    app.get('/me', (c) => c.json(getCurrentUser(c)));
    return app;
  };
  const get = (app: ReturnType<typeof appWith>, authorization?: string) =>
    app.request('/me', { headers: authorization ? { authorization } : {} });

  beforeAll(async () => {
    idp = await startTestIssuer();
  });
  afterAll(() => idp.close());

  const bob = {
    sub: 'bob-sub',
    email: 'Bob.Hussain@acme.test',
    name: 'Bob Hussain',
    roles: ['employee', 'default-roles-acme', 'offline_access'],
  };

  it('identifies the caller from a valid token, keeping only roles Acme knows', async () => {
    const res = await get(appWith(), `Bearer ${await idp.userToken(bob)}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: 'bob-sub',
      name: 'Bob Hussain',
      email: 'bob.hussain@acme.test',
      roles: ['employee'],
    });
  });

  it('hands the raw token to the caller for the token exchange, and only through getCurrentUser', async () => {
    const token = await idp.userToken(bob);
    const body = (await (await get(appWith(), `Bearer ${token}`)).json()) as { token: string };
    expect(body.token).toBe(token);
  });

  it('answers 401 with WWW-Authenticate: Bearer when there is no token', async () => {
    for (const header of [undefined, '', 'Basic abc', 'Bearer', 'Bearer a b']) {
      const res = await get(appWith(), header);
      expect(res.status, String(header)).toBe(401);
      expect(res.headers.get('www-authenticate')).toMatch(/^Bearer/);
      expect(res.headers.get('www-authenticate')).not.toContain('invalid_token');
    }
  });

  it('answers 401 invalid_token for every kind of bad token, and never echoes it', async () => {
    const bad = await idp.badTokens(bob, 'company-ai-api');
    expect(Object.keys(bad).length).toBeGreaterThanOrEqual(9);
    for (const [name, token] of Object.entries(bad)) {
      const res = await get(appWith(), `Bearer ${token}`);
      expect(res.status, name).toBe(401);
      expect(res.headers.get('www-authenticate'), name).toContain('invalid_token');
      expect(JSON.stringify(await res.json()), name).not.toContain(token);
    }
  });

  it('rejects a token that is for an MCP server, not for this API', async () => {
    const forHr = await idp.sign({ ...bob, aud: 'mcp-hr' });
    expect((await get(appWith(), `Bearer ${forHr}`)).status).toBe(401);
  });

  it('answers 503 (not 401) when the identity provider keys cannot be fetched', async () => {
    const lost = createTokenVerifier({
      issuer: idp.issuer,
      audience: 'company-ai-api',
      jwksUrl: 'http://127.0.0.1:1/certs',
      jwksTimeoutMs: 300,
    });
    const res = await get(appWith(lost), `Bearer ${await idp.userToken(bob)}`);
    expect(res.status).toBe(503);
  });

  it('normalises a hostile display name at the boundary', async () => {
    const token = await idp.userToken({
      ...bob,
      name: `  Mallory\n{{company}}\u0000 ${'x'.repeat(300)}`,
    });
    const body = (await (await get(appWith(), `Bearer ${token}`)).json()) as { name: string };
    expect([...body.name].some((ch) => ch < ' ' || ch === '{' || ch === '}')).toBe(false);
    expect(body.name.length).toBeLessThanOrEqual(100);
    expect(body.name.startsWith('Mallory company')).toBe(true);
    expect(body.name.endsWith('…')).toBe(true);
  });

  it('falls back to the username, then to a neutral name', async () => {
    const viaUsername = await idp.userToken({ sub: 's1', preferred_username: 'bob' });
    const bare = await idp.userToken({ sub: 's2', name: '\n\n' });
    const a = (await (await get(appWith(), `Bearer ${viaUsername}`)).json()) as { name: string };
    const b = (await (await get(appWith(), `Bearer ${bare}`)).json()) as { name: string };
    expect(a.name).toBe('bob');
    expect(b.name).toBe('Acme user');
  });

  it('gives a token with no roles no roles (least privilege)', async () => {
    const body = (await (
      await get(appWith(), `Bearer ${await idp.userToken({ sub: 's3' })}`)
    ).json()) as {
      roles: string[];
    };
    expect(body.roles).toEqual([]);
  });
});
