import type { Role } from '@company-ai/contracts';
import {
  IdentityProviderUnavailableError,
  TokenRejectedError,
  type TokenVerifier,
} from '@company-ai/oidc';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { AppError, toErrorResponse } from '../../core/errors.js';
import type { AppEnv } from '../../core/http.js';
import { normaliseDisplayName } from './identity.claims.js';
import type { CurrentUser } from './identity.types.js';

/** Shown when a token has no usable name. */
const FALLBACK_NAME = 'Acme user';

/**
 * Dev mode: every request acts as one configured user, no token needed. `main` refuses this when
 * `NODE_ENV=production` (see `core/config.ts`).
 */
export function createDevIdentity(options: {
  devUserId: string;
  devUserName: string;
  devUserEmail: string;
  devUserRoles: Role[];
}) {
  const name = normaliseDisplayName(options.devUserName) ?? FALLBACK_NAME;
  return createMiddleware<AppEnv>(async (c, next) => {
    c.set('userId', options.devUserId);
    c.set('userName', name);
    c.set('userEmail', options.devUserEmail);
    c.set('userRoles', options.devUserRoles);
    c.set('userToken', '');
    await next();
  });
}

/**
 * OIDC mode: the caller must send `Authorization: Bearer <access token>` issued by the identity
 * provider for this API (`aud`). A missing or invalid token is a 401 with a `WWW-Authenticate`
 * header (RFC 6750); if the provider's keys cannot be fetched it is a 503, not the user's fault.
 * Claims are normalised here (name, roles) and nowhere downstream.
 */
export function createOidcIdentity({ verifier }: { verifier: TokenVerifier }) {
  const unauthorized = (c: Context<AppEnv>, challenge: string, message: string) => {
    const { body } = toErrorResponse(AppError.unauthorized(message), c.get('requestId'));
    return c.json(body, 401, { 'WWW-Authenticate': challenge });
  };

  return createMiddleware<AppEnv>(async (c, next) => {
    const header = c.req.header('authorization');
    const match = header ? /^Bearer +([^\s]+)$/i.exec(header) : null;
    if (!match?.[1]) {
      return unauthorized(c, 'Bearer realm="company-ai"', 'Authentication required');
    }
    try {
      const verified = await verifier.verify(match[1]);
      c.set('userId', verified.sub);
      c.set(
        'userName',
        normaliseDisplayName(verified.name) ??
          normaliseDisplayName(verified.preferredUsername) ??
          FALLBACK_NAME,
      );
      c.set('userEmail', verified.email ?? '');
      c.set('userRoles', verified.roles);
      c.set('userToken', match[1]);
    } catch (err) {
      if (err instanceof TokenRejectedError) {
        // The reason is for operators; the client only learns that the token was not accepted.
        c.get('logger').warn({ reason: err.reason }, 'token rejected');
        return unauthorized(
          c,
          'Bearer realm="company-ai", error="invalid_token"',
          'Invalid or expired token',
        );
      }
      if (err instanceof IdentityProviderUnavailableError) {
        c.get('logger').error({ err }, 'identity provider unreachable');
        throw AppError.unavailable('Sign-in is temporarily unavailable');
      }
      throw err;
    }
    await next();
  });
}

/** The user making this request. Throws 401 if no identity middleware ran. */
export function getCurrentUser(c: {
  get(key: 'userId' | 'userName' | 'userEmail' | 'userToken'): string | undefined;
  get(key: 'userRoles'): Role[] | undefined;
}): CurrentUser {
  const id = c.get('userId');
  if (!id) throw AppError.unauthorized();
  return {
    id,
    name: c.get('userName') ?? id,
    email: c.get('userEmail') ?? '',
    roles: c.get('userRoles') ?? [],
    token: c.get('userToken') ?? '',
  };
}
