import { describe, expect, it } from 'vitest';
import { createHttpApp } from '../../core/http.js';
import { createLogger } from '../../core/logger.js';
import { createIdentityMiddleware, getCurrentUser } from './index.js';

const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });

describe('identity placeholder', () => {
  it('makes the configured dev user available through getCurrentUser', async () => {
    const app = createHttpApp(logger);
    app.use(
      createIdentityMiddleware({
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
    });
  });

  it('answers 401 when the middleware did not run', async () => {
    const app = createHttpApp(logger);
    app.get('/me', (c) => c.json(getCurrentUser(c)));
    expect((await app.request('/me')).status).toBe(401);
  });
});
