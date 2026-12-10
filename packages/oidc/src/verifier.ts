import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload } from 'jose';
import { z } from 'zod';
import { knownRoles } from './roles.js';
import type { Role } from '@company-ai/contracts';

/** Asymmetric algorithms only. Never `none`, never HS*: see "algorithm confusion" in LAYER-5. */
export const ALLOWED_ALGORITHMS = ['RS256', 'ES256'];

/** How far clocks of the identity provider and this server may differ. */
export const DEFAULT_CLOCK_TOLERANCE_SECONDS = 30;

/** Keycloak's key endpoint under an issuer URL. The default for `OIDC_JWKS_URL` everywhere. */
export function defaultJwksUrl(issuer: string): string {
  return `${issuer.replace(/\/$/, '')}/protocol/openid-connect/certs`;
}

export interface TokenVerifierOptions {
  /** The `iss` the token must carry, e.g. `http://localhost:8080/realms/acme`. */
  issuer: string;
  /** The `aud` the token must carry: the name of the service that verifies it. */
  audience: string;
  /** Where the identity provider publishes its public keys. */
  jwksUrl: string;
  clockToleranceSeconds?: number;
  /** Give up on fetching keys after this long. */
  jwksTimeoutMs?: number;
}

/** What a verified token tells us. Only the fields the system uses, validated. */
export interface VerifiedToken {
  /** Stable id of the person (the `sub` claim). */
  sub: string;
  /** Work email, lower-cased, if the token has a valid one. */
  email: string | undefined;
  /** The raw display-name claims: NOT yet safe for a prompt (the API normalises them). */
  name: string | undefined;
  preferredUsername: string | undefined;
  /** Known roles only (see `knownRoles`). */
  roles: Role[];
  /** Expiry as epoch seconds. */
  expiresAt: number;
}

/** The token is not acceptable: expired, wrong audience, forged, ... The message is for logs. */
export class TokenRejectedError extends Error {
  constructor(
    readonly reason:
      | 'expired'
      | 'not_yet_valid'
      | 'wrong_issuer'
      | 'wrong_audience'
      | 'bad_algorithm'
      | 'bad_signature'
      | 'unknown_key'
      | 'malformed'
      | 'bad_claims',
    message: string,
  ) {
    super(message);
    this.name = 'TokenRejectedError';
  }
}

/** The token could not be checked because the identity provider's keys are unreachable. */
export class IdentityProviderUnavailableError extends Error {
  constructor(options?: { cause: unknown }) {
    super('The identity provider could not be reached to fetch its signing keys', options);
    this.name = 'IdentityProviderUnavailableError';
  }
}

export interface TokenVerifier {
  /** Throws `TokenRejectedError` for a bad token, `IdentityProviderUnavailableError` if keys cannot be had. */
  verify(token: string): Promise<VerifiedToken>;
}

const ClaimsSchema = z.object({
  // The subject becomes a database key, a Redis key and a log field: printable ASCII only.
  sub: z.string().regex(/^[\x21-\x7e]{1,256}$/),
  email: z.email().optional().catch(undefined),
  name: z.string().optional().catch(undefined),
  preferred_username: z.string().optional().catch(undefined),
  roles: z.unknown().optional(),
  exp: z.number(),
});

function reject(err: unknown): never {
  if (err instanceof errors.JWTExpired) throw new TokenRejectedError('expired', 'token expired');
  if (err instanceof errors.JWTClaimValidationFailed) {
    const reason =
      err.claim === 'iss'
        ? 'wrong_issuer'
        : err.claim === 'aud'
          ? 'wrong_audience'
          : err.claim === 'nbf'
            ? 'not_yet_valid'
            : 'bad_claims';
    throw new TokenRejectedError(reason, `token claim "${err.claim}" rejected (${err.reason})`);
  }
  if (err instanceof errors.JOSEAlgNotAllowed) {
    throw new TokenRejectedError('bad_algorithm', 'token algorithm not allowed');
  }
  if (err instanceof errors.JWSSignatureVerificationFailed) {
    throw new TokenRejectedError('bad_signature', 'token signature invalid');
  }
  if (err instanceof errors.JWKSNoMatchingKey || err instanceof errors.JWKSMultipleMatchingKeys) {
    throw new TokenRejectedError('unknown_key', 'no signing key matches the token');
  }
  // A key fetch that fails is the identity provider's problem, not the token's.
  if (
    err instanceof errors.JWKSTimeout ||
    (err instanceof errors.JOSEError && err.code === 'ERR_JOSE_GENERIC') ||
    !(err instanceof errors.JOSEError)
  ) {
    throw new IdentityProviderUnavailableError({ cause: err });
  }
  throw new TokenRejectedError('malformed', 'token malformed');
}

/**
 * Verify access tokens against the identity provider's JWKS. Checks, in this order: the signature
 * with an allow-listed algorithm (RS256, ES256), then issuer, audience, expiry and not-before (with
 * 30 s of clock skew). Keys are fetched lazily and cached; an unknown `kid` triggers one refetch
 * (rate limited), which is how key rotation is picked up.
 */
export function createTokenVerifier(options: TokenVerifierOptions): TokenVerifier {
  const jwks = createRemoteJWKSet(new URL(options.jwksUrl), {
    timeoutDuration: options.jwksTimeoutMs ?? 3000,
    cooldownDuration: 30_000,
    cacheMaxAge: 10 * 60_000,
  });

  return {
    async verify(token) {
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, jwks, {
          algorithms: ALLOWED_ALGORITHMS,
          issuer: options.issuer,
          audience: options.audience,
          clockTolerance: options.clockToleranceSeconds ?? DEFAULT_CLOCK_TOLERANCE_SECONDS,
          requiredClaims: ['sub', 'exp'],
        }));
      } catch (err) {
        return reject(err);
      }
      const claims = ClaimsSchema.safeParse(payload);
      if (!claims.success) throw new TokenRejectedError('bad_claims', 'token claims malformed');
      return {
        sub: claims.data.sub,
        email: claims.data.email?.toLowerCase(),
        name: claims.data.name,
        preferredUsername: claims.data.preferred_username,
        roles: knownRoles(claims.data.roles),
        expiresAt: claims.data.exp,
      };
    },
  };
}
