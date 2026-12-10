import { createMiddleware } from 'hono/factory';
import { AppError } from '../../core/errors.js';
import type { AppEnv } from '../../core/http.js';
import type { CurrentUser } from './identity.types.js';

/**
 * Placeholder until layer 5: every request acts as `devUserId`. Layer 5 replaces this body with
 * JWT verification; `getCurrentUser` and the middleware's place in `app.ts` stay the same.
 */
export function createIdentityMiddleware(options: {
  devUserId: string;
  devUserName: string;
  devUserEmail: string;
  devUserRoles: string[];
}) {
  return createMiddleware<AppEnv>(async (c, next) => {
    c.set('userId', options.devUserId);
    c.set('userName', options.devUserName);
    c.set('userEmail', options.devUserEmail);
    c.set('userRoles', options.devUserRoles);
    await next();
  });
}

/** The user making this request. Throws 401 if the identity middleware did not run. */
export function getCurrentUser(c: {
  get(key: 'userId' | 'userName' | 'userEmail'): string | undefined;
  get(key: 'userRoles'): string[] | undefined;
}): CurrentUser {
  const id = c.get('userId');
  if (!id) throw AppError.unauthorized();
  return {
    id,
    name: c.get('userName') ?? id,
    email: c.get('userEmail') ?? '',
    roles: c.get('userRoles') ?? [],
  };
}
