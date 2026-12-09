import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * INSECURE PLACEHOLDER (layer 4). The API proves it is "our API" with one shared secret and then
 * CLAIMS who the user is in `X-User-Email`. Anyone who knows the secret can claim to be anyone, and
 * the servers do not check what the user may do. Layer 5 replaces all of this: the API forwards the
 * user's own OAuth token and each server verifies it and applies policy itself.
 */
export const USER_EMAIL_HEADER = 'x-user-email';

/** Constant-time comparison of the bearer token with the expected secret. */
export function hasValidServiceToken(authorization: string | undefined, expected: string): boolean {
  const match = /^Bearer (.+)$/.exec(authorization ?? '');
  if (!match?.[1]) return false;
  // Hash first: timingSafeEqual needs equal lengths and this hides the secret's length too.
  const given = createHash('sha256').update(match[1]).digest();
  const wanted = createHash('sha256').update(expected).digest();
  return timingSafeEqual(given, wanted);
}
