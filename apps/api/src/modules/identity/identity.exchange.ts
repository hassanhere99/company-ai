import { createHash } from 'node:crypto';
import { z } from 'zod';

const EXCHANGE = 'urn:ietf:params:oauth:grant-type:token-exchange';
const ACCESS_TOKEN = 'urn:ietf:params:oauth:token-type:access_token';

/** The identity provider refused, or could not be asked. Never contains a token. */
export class TokenExchangeError extends Error {
  constructor(
    message: string,
    /** HTTP status of the identity provider's answer, if there was one. */
    readonly status?: number,
    /** The OAuth `error` code ("access_denied", "invalid_request", ...), if there was one. */
    readonly oauthError?: string,
  ) {
    super(message);
    this.name = 'TokenExchangeError';
  }
}

/** Tokens for calling the MCP servers (ADR 0002). One audience per MCP server. */
export interface TokenExchanger {
  /**
   * A short-lived token with `aud=<audience>`, the same subject, email and roles as `userToken`,
   * obtained by OAuth 2.0 Token Exchange (RFC 8693). The user's own token is never sent to an MCP
   * server. Cached per (user token, audience) until shortly before it expires; concurrent calls for
   * the same pair share one request. Failures are not cached.
   */
  forUser(userToken: string, audience: string, signal?: AbortSignal): Promise<string>;
  /**
   * A token for the API's own identity (no user, no roles, no email) with `aud=<audience>`, to
   * discover an MCP server's tools at startup. A server lets it list tools and nothing else.
   */
  forService(audience: string, signal?: AbortSignal): Promise<string>;
}

export interface TokenExchangerOptions {
  /** The provider's token endpoint. */
  tokenUrl: string;
  /** The confidential client the API is (`company-ai-api`) and its secret. */
  clientId: string;
  clientSecret: string;
  /** Give up on the provider after this long. */
  timeoutMs?: number;
  /** Stop using a cached token this long before it expires, so it never expires in flight. */
  refreshSkewSeconds?: number;
  /** Most cached tokens at once; the oldest go first. */
  maxEntries?: number;
  now?: () => number;
  fetch?: typeof fetch;
}

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive().optional(),
});

interface Cached {
  token: string;
  /** Epoch ms after which the token must not be used. */
  usableUntil: number;
}

/** Cache keys hold a hash, so no token text sits in a map key or a heap snapshot label. */
const keyOf = (userToken: string, audience: string) =>
  `${createHash('sha256').update(userToken).digest('hex')}|${audience}`;

export function createTokenExchanger(options: TokenExchangerOptions): TokenExchanger {
  const {
    tokenUrl,
    clientId,
    clientSecret,
    timeoutMs = 5000,
    refreshSkewSeconds = 10,
    maxEntries = 1000,
    now = Date.now,
    fetch: doFetch = fetch,
  } = options;
  const cache = new Map<string, Cached>();
  const inFlight = new Map<string, Promise<string>>();
  const basic = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`;

  async function post(params: Record<string, string>, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await doFetch(tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: basic },
        body: new URLSearchParams(params),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      throw new TokenExchangeError(
        timeout.aborted
          ? 'The identity provider did not answer in time'
          : 'The identity provider could not be reached',
      );
    }
    const body: unknown = await res.json().catch(() => undefined);
    if (!res.ok) {
      const code = z.object({ error: z.string() }).safeParse(body);
      throw new TokenExchangeError(
        `The identity provider refused the request (${res.status}${code.success ? ` ${code.data.error}` : ''})`,
        res.status,
        code.success ? code.data.error : undefined,
      );
    }
    const parsed = TokenResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new TokenExchangeError('The identity provider sent an answer without an access token');
    }
    return parsed.data;
  }

  /** Cached value if still good, else one shared request that fills the cache. */
  async function cached(
    key: string,
    fetchToken: () => Promise<z.infer<typeof TokenResponseSchema>>,
  ): Promise<string> {
    const hit = cache.get(key);
    if (hit && now() < hit.usableUntil) return hit.token;
    const running = inFlight.get(key);
    if (running) return running;

    const request = (async () => {
      const fresh = await fetchToken();
      const usableUntil = now() + ((fresh.expires_in ?? 0) - refreshSkewSeconds) * 1000;
      if (usableUntil > now()) {
        cache.delete(key); // re-insert at the end: Map order is age order
        cache.set(key, { token: fresh.access_token, usableUntil });
        for (const [k, v] of cache) {
          if (cache.size <= maxEntries) break;
          if (v.usableUntil <= now() || k !== key) cache.delete(k);
        }
      }
      return fresh.access_token;
    })().finally(() => inFlight.delete(key));
    inFlight.set(key, request);
    return request;
  }

  const exchange = (subjectToken: string, audience: string, signal?: AbortSignal) =>
    post(
      {
        grant_type: EXCHANGE,
        subject_token: subjectToken,
        subject_token_type: ACCESS_TOKEN,
        requested_token_type: ACCESS_TOKEN,
        audience,
      },
      signal,
    );

  return {
    forUser: (userToken, audience, signal) =>
      cached(keyOf(userToken, audience), () => exchange(userToken, audience, signal)),

    forService: (audience, signal) =>
      cached(keyOf('service', audience), async () => {
        // The API's own token first (client credentials), then exchanged for the server's audience:
        // Keycloak allows a client to exchange a token that was issued to itself.
        const own = await cached(keyOf('service', 'client-credentials'), () =>
          post({ grant_type: 'client_credentials' }, signal),
        );
        return exchange(own, audience, signal);
      }),
  };
}
