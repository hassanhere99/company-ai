import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import {
  exportJWK,
  exportSPKI,
  generateKeyPair,
  jwtVerify,
  SignJWT,
  type CryptoKey,
  type JWK,
} from 'jose';

/**
 * A tiny OpenID provider for tests, served on a random port, so no test needs Keycloak.
 *
 * - `GET <issuer>/protocol/openid-connect/certs`: the JWKS (same paths as Keycloak).
 * - `POST <issuer>/protocol/openid-connect/token`: `client_credentials` and the RFC 8693 token
 *   exchange that the API uses to get an MCP server's token (see docs/adr/0002).
 *
 * It follows the same rules as Keycloak's standard token exchange: the client must authenticate,
 * the subject token must be one of ours, unexpired, and carry the requesting client in `aud`; the
 * new token has only the requested audience, the same subject and roles, and never outlives the
 * subject token. Everything else is a plain OAuth error.
 */
export const TEST_API_CLIENT_ID = 'company-ai-api';
export const TEST_API_CLIENT_SECRET = 'test-api-client-secret';
/** The audience of tokens meant for the API itself. */
export const TEST_API_AUDIENCE = 'company-ai-api';
export const TEST_MCP_AUDIENCES = ['mcp-hr', 'mcp-jira', 'mcp-slack'];

export interface TestUserClaims {
  sub: string;
  email?: string;
  name?: string;
  preferred_username?: string;
  /** Roles exactly as the identity provider would put them in the flat `roles` claim. */
  roles?: unknown;
}

export interface TestTokenClaims extends TestUserClaims {
  /** Defaults to the API's audience. */
  aud?: string | string[];
  azp?: string;
}

export interface SignOptions {
  /** Lifetime from `now`; negative gives an already expired token. Default 300. */
  expiresInSeconds?: number;
  /** Seconds from now until the token becomes valid (nbf). */
  notBeforeSeconds?: number;
  issuer?: string;
  kid?: string;
}

export interface ExchangeRecord {
  grant: 'token-exchange' | 'client_credentials';
  audience: string | undefined;
  sub: string;
}

export interface TestIssuer {
  /** The `iss` of every token: `http://127.0.0.1:<port>/realms/acme`. */
  issuer: string;
  jwksUrl: string;
  tokenUrl: string;
  /** Sign any claims with the issuer's key (aud defaults to the API). */
  sign(claims: TestTokenClaims, options?: SignOptions): Promise<string>;
  /** A token for the API (aud `company-ai-api`), as the web client would hold after login. */
  userToken(claims: TestUserClaims, options?: SignOptions): Promise<string>;
  /**
   * Tokens that must ALL be rejected, whatever they claim: expired, wrong audience, wrong issuer,
   * `alg: none`, HS256 signed with our public key (algorithm confusion), unknown kid, tampered.
   * `audience` is the audience the verifier under test expects.
   */
  badTokens(
    claims: Omit<TestTokenClaims, 'aud'>,
    audience: string,
  ): Promise<Record<string, string>>;
  /** Every grant the token endpoint served, in order. */
  exchanges: ExchangeRecord[];
  /** Lifetime of the tokens it issues, in seconds (default 300). Tests shorten it. */
  tokenLifetimeSeconds: number;
  /** While set, the exchange endpoint answers 403 `access_denied` for matching requests. */
  denyExchange: ((req: { sub: string; audience: string | undefined }) => boolean) | undefined;
  close(): Promise<void>;
}

const b64url = (value: string | Uint8Array) => Buffer.from(value).toString('base64url');

export async function startTestIssuer(
  options: { clients?: Record<string, string>; allowedAudiences?: string[] } = {},
): Promise<TestIssuer> {
  const clients = options.clients ?? { [TEST_API_CLIENT_ID]: TEST_API_CLIENT_SECRET };
  const allowedAudiences = options.allowedAudiences ?? TEST_MCP_AUDIENCES;
  const kid = `test-key-${randomUUID().slice(0, 8)}`;
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };

  // The port is only known once listening, and the issuer URL contains it.
  const state = { issuer: '', port: 0 };
  const issuerOf = (port: number) => `http://127.0.0.1:${port}/realms/acme`;

  async function signWith(
    key: CryptoKey,
    claims: TestTokenClaims,
    opts: SignOptions = {},
    header: { alg: string; kid?: string } = { alg: 'RS256', kid },
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const { aud = TEST_API_AUDIENCE, ...rest } = claims;
    const jwt = new SignJWT({ ...rest, jti: randomUUID() })
      .setProtectedHeader({ ...header, typ: 'JWT' })
      .setIssuer(opts.issuer ?? state.issuer)
      .setAudience(aud)
      .setIssuedAt(now)
      .setExpirationTime(now + (opts.expiresInSeconds ?? 300));
    if (opts.notBeforeSeconds !== undefined) jwt.setNotBefore(now + opts.notBeforeSeconds);
    return await jwt.sign(key);
  }

  const issuer: TestIssuer = {
    get issuer() {
      return state.issuer;
    },
    get jwksUrl() {
      return `${state.issuer}/protocol/openid-connect/certs`;
    },
    get tokenUrl() {
      return `${state.issuer}/protocol/openid-connect/token`;
    },
    sign: (claims, opts) =>
      signWith(privateKey, claims, opts, { alg: 'RS256', kid: opts?.kid ?? kid }),
    userToken: (claims, opts) => signWith(privateKey, { ...claims, aud: TEST_API_AUDIENCE }, opts),
    async badTokens(claims, audience) {
      const good = { ...claims, aud: audience };
      const valid = await signWith(privateKey, good);
      const [header, payload, signature] = valid.split('.') as [string, string, string];
      const other = await generateKeyPair('RS256');
      const publicPem = await exportSPKI(publicKey);
      const hs256 = await new SignJWT({ ...good })
        .setProtectedHeader({ alg: 'HS256', kid })
        .setIssuer(state.issuer)
        .setAudience(audience)
        .setExpirationTime('5m')
        .sign(new TextEncoder().encode(publicPem));
      const tamperedPayload = b64url(
        JSON.stringify({
          ...(JSON.parse(Buffer.from(payload, 'base64url').toString()) as object),
          roles: ['admin'],
        }),
      );
      return {
        expired: await signWith(privateKey, good, { expiresInSeconds: -120 }),
        'wrong audience': await signWith(privateKey, { ...good, aud: 'some-other-service' }),
        'wrong issuer': await signWith(privateKey, good, {
          issuer: 'https://evil.example/realms/acme',
        }),
        'not valid yet': await signWith(privateKey, good, { notBeforeSeconds: 3600 }),
        'alg none': `${b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${payload}.`,
        'HS256 signed with the public key': hs256,
        'unknown kid': await signWith(other.privateKey, good, {}, { alg: 'RS256', kid: 'nope' }),
        'signed by another key, same kid': await signWith(other.privateKey, good),
        'tampered payload': `${header}.${tamperedPayload}.${signature}`,
        'not a jwt': 'definitely-not-a-token',
      };
    },
    exchanges: [],
    tokenLifetimeSeconds: 300,
    denyExchange: undefined,
    close: () => closeServer(),
  };

  const oauthError = (error: string, status: 400 | 401 | 403, description: string) =>
    Response.json({ error, error_description: description }, { status });

  const app = new Hono();
  app.get('/realms/acme/protocol/openid-connect/certs', (c) => c.json({ keys: [jwk] }));
  app.post('/realms/acme/protocol/openid-connect/token', async (c) => {
    const form = new URLSearchParams(await c.req.text());
    const basic = /^Basic (.+)$/.exec(c.req.header('authorization') ?? '')?.[1];
    const [basicId, basicSecret] = basic
      ? Buffer.from(basic, 'base64').toString().split(':')
      : [undefined, undefined];
    const clientId = basicId ?? form.get('client_id') ?? '';
    const secret = basicSecret ?? form.get('client_secret') ?? '';
    if (!clientId || clients[clientId] === undefined || clients[clientId] !== secret) {
      return oauthError('invalid_client', 401, 'Invalid client or Invalid client credentials');
    }

    const grant = form.get('grant_type');
    const lifetime = issuer.tokenLifetimeSeconds;
    if (grant === 'client_credentials') {
      issuer.exchanges.push({
        grant: 'client_credentials',
        audience: undefined,
        sub: `service-account-${clientId}`,
      });
      const accessToken = await signWith(
        privateKey,
        { sub: `service-account-${clientId}`, aud: clientId, roles: [] },
        { expiresInSeconds: lifetime },
      );
      return c.json({ access_token: accessToken, token_type: 'Bearer', expires_in: lifetime });
    }

    if (grant !== 'urn:ietf:params:oauth:grant-type:token-exchange') {
      return oauthError('unsupported_grant_type', 400, 'Unsupported grant_type');
    }
    if (form.get('subject_token_type') !== 'urn:ietf:params:oauth:token-type:access_token') {
      return oauthError('invalid_request', 400, 'Invalid token type, must be access_token');
    }
    const subjectToken = form.get('subject_token') ?? '';
    let subject: Awaited<ReturnType<typeof jwtVerify>>['payload'];
    try {
      ({ payload: subject } = await jwtVerify(subjectToken, publicKey, {
        issuer: state.issuer,
        algorithms: ['RS256'],
      }));
    } catch {
      return oauthError('invalid_request', 400, 'Invalid token');
    }
    const subjectAudiences = [subject.aud ?? []].flat();
    if (!subjectAudiences.includes(clientId)) {
      return oauthError('access_denied', 403, 'Client is not within the token audience');
    }
    const audience = form.get('audience') ?? undefined;
    if (!audience || !allowedAudiences.includes(audience)) {
      return oauthError('invalid_request', 400, 'Requested audience not available');
    }
    if (issuer.denyExchange?.({ sub: String(subject.sub), audience })) {
      return oauthError('access_denied', 403, 'Client not allowed to exchange');
    }
    issuer.exchanges.push({ grant: 'token-exchange', audience, sub: String(subject.sub) });
    const subjectExp = Number(subject.exp);
    const expiresIn = Math.max(1, Math.min(lifetime, subjectExp - Math.floor(Date.now() / 1000)));
    const accessToken = await signWith(
      privateKey,
      {
        sub: String(subject.sub),
        aud: audience,
        azp: clientId,
        ...(typeof subject.email === 'string' ? { email: subject.email } : {}),
        ...(typeof subject.name === 'string' ? { name: subject.name } : {}),
        roles: subject.roles,
      },
      { expiresInSeconds: expiresIn },
    );
    return c.json({
      access_token: accessToken,
      token_type: 'Bearer',
      issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      expires_in: expiresIn,
    });
  });

  const server = await new Promise<Server>((resolve) => {
    const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info) => {
      state.port = info.port;
      state.issuer = issuerOf(info.port);
      resolve(s as Server);
    });
  });
  function closeServer() {
    return new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
  return issuer;
}
