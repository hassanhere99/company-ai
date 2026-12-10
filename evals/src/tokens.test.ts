import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { keycloakTokens } from './tokens.js';

let server: Server;
let issuer = '';
const grants: URLSearchParams[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const form = new URLSearchParams(body);
      grants.push(form);
      if (form.get('username') === 'mallory') {
        res.writeHead(401).end('{"error":"invalid_grant","detail":"secret internal text"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: `tok-${form.get('username')}`, expires_in: 300 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/realms/acme`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('keycloakTokens', () => {
  it('uses the dev password grant with the dev password of each user, and reuses the token', async () => {
    const tokens = keycloakTokens({ issuer });
    expect(await tokens('alice')).toBe('tok-alice');
    expect(await tokens('alice')).toBe('tok-alice');
    expect(grants).toHaveLength(1);
    expect(Object.fromEntries(grants[0] ?? [])).toEqual({
      grant_type: 'password',
      client_id: 'company-ai-evals',
      username: 'alice',
      password: 'alice-dev-password',
    });
  });

  it('says which user was refused, without repeating the server body', async () => {
    const tokens = keycloakTokens({ issuer });
    // "mallory" is not an eval user: cast only to reach the refusal path.
    const refused = tokens('mallory' as 'alice');
    await expect(refused).rejects.toThrow(
      'Keycloak refused the password grant for mallory: HTTP 401',
    );
    await expect(refused).rejects.not.toThrow(/secret internal text/);
  });
});
