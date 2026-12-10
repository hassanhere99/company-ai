import type { EvalUser } from './suite.js';
import type { TokenSource } from './runner.js';

/**
 * Tokens from Keycloak with the password grant, for the dev realm only: the four users have known
 * passwords (`<name>-dev-password`) and the `company-ai-evals` client exists only in
 * `infra/keycloak/realm-acme.json`. The password grant is deprecated in OAuth 2.1 and must never be
 * enabled on a production realm; `docs/DEPLOY.md` says how production differs.
 */
export function keycloakTokens(options: {
  /** e.g. `http://localhost:8080/realms/acme` */
  issuer: string;
  clientId?: string;
}): TokenSource {
  const clientId = options.clientId ?? 'company-ai-evals';
  const cache = new Map<EvalUser, { token: string; expiresAt: number }>();
  return async (user) => {
    const cached = cache.get(user);
    if (cached && cached.expiresAt > Date.now() + 10_000) return cached.token;
    const res = await fetch(`${options.issuer}/protocol/openid-connect/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'password',
        client_id: clientId,
        username: user,
        password: `${user}-dev-password`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`Keycloak refused the password grant for ${user}: HTTP ${res.status}`);
    }
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error(`Keycloak answered without a token for ${user}`);
    cache.set(user, {
      token: body.access_token,
      expiresAt: Date.now() + (body.expires_in ?? 60) * 1000,
    });
    return body.access_token;
  };
}
