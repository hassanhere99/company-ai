import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ROLES } from '@company-ai/contracts';
import { DEMO_PEOPLE } from '@company-ai/mcp-hr';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

/**
 * We cannot run Keycloak here, so this is the next best thing: the realm file is data, and the
 * properties the security design depends on are checked against it. (The behaviour itself is tested
 * against the test issuer, which follows the same protocol rules.)
 */
const Client = z.object({
  clientId: z.string(),
  description: z.string().optional(),
  publicClient: z.boolean().optional(),
  bearerOnly: z.boolean().optional(),
  standardFlowEnabled: z.boolean().optional(),
  directAccessGrantsEnabled: z.boolean().optional(),
  redirectUris: z.array(z.string()).optional(),
  attributes: z.record(z.string(), z.string()).optional(),
  defaultClientScopes: z.array(z.string()),
  optionalClientScopes: z.array(z.string()).optional(),
});
const Realm = z.object({
  realm: z.string(),
  roles: z.object({
    realm: z.array(
      z.object({
        name: z.string(),
        composites: z.object({ client: z.record(z.string(), z.array(z.string())) }),
      }),
    ),
  }),
  clients: z.array(Client),
  users: z.array(
    z.object({
      username: z.string(),
      email: z.string().optional(),
      realmRoles: z.array(z.string()),
      serviceAccountClientId: z.string().optional(),
    }),
  ),
  clientScopes: z.array(
    z.object({
      name: z.string(),
      protocolMappers: z
        .array(
          z.object({
            protocolMapper: z.string(),
            config: z.record(z.string(), z.string()),
          }),
        )
        .optional(),
    }),
  ),
});
const realm = Realm.parse(
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL('../../infra/keycloak/realm-acme.json', import.meta.url)),
      'utf8',
    ),
  ),
);
const client = (id: string) => {
  const found = realm.clients.find((c) => c.clientId === id);
  if (!found) throw new Error(`no client ${id}`);
  return found;
};

describe('infra/keycloak/realm-acme.json', () => {
  it('has the four roles Acme knows, no more', () => {
    expect(realm.realm).toBe('acme');
    expect(realm.roles.realm.map((r) => r.name).sort()).toEqual([...ROLES].sort());
  });

  it('has one user per role, and each is a person in the HR demo data', () => {
    const people = realm.users.filter((u) => !u.serviceAccountClientId);
    expect(Object.fromEntries(people.map((u) => [u.username, u.realmRoles]))).toEqual({
      alice: ['intern'],
      bob: ['employee'],
      carol: ['hr'],
      dave: ['admin'],
    });
    const hrEmails = new Set(DEMO_PEOPLE.map((p) => p.email));
    for (const u of people) expect(hrEmails.has(u.email ?? ''), u.username).toBe(true);
  });

  it('the web client is public, uses the code flow with PKCE S256 and nothing else', () => {
    const web = client('company-ai-web');
    expect(web).toMatchObject({
      publicClient: true,
      standardFlowEnabled: true,
      directAccessGrantsEnabled: false,
    });
    expect(web.attributes?.['pkce.code.challenge.method']).toBe('S256');
    expect(web.redirectUris).toEqual(['http://localhost:3000/*']);
  });

  it('only the dev-only evals client may use the password grant, and its tokens are for the API only', () => {
    const withPasswordGrant = realm.clients
      .filter((c) => c.directAccessGrantsEnabled)
      .map((c) => c.clientId);
    expect(withPasswordGrant).toEqual(['company-ai-evals']);
    const evals = client('company-ai-evals');
    expect(evals).toMatchObject({ publicClient: true, standardFlowEnabled: false });
    expect(evals.description).toContain('DEV ONLY');
    const scopes = [...evals.defaultClientScopes, ...(evals.optionalClientScopes ?? [])];
    expect(scopes).toContain('acme-api-audience');
    expect(scopes.filter((s) => s.startsWith('mcp-'))).toEqual([]);
  });

  it('web tokens are for the API only: the web client has no MCP audience scope (no passthrough)', () => {
    const web = client('company-ai-web');
    const all = [...web.defaultClientScopes, ...(web.optionalClientScopes ?? [])];
    expect(all).toContain('acme-api-audience');
    expect(all.filter((s) => s.startsWith('mcp-'))).toEqual([]);
    const audience = realm.clientScopes
      .find((s) => s.name === 'acme-api-audience')
      ?.protocolMappers?.map((m) => m.config['included.client.audience']);
    expect(audience).toEqual(['company-ai-api']);
  });

  it('the API client is confidential, may exchange tokens, and gets the three MCP audiences', () => {
    const api = client('company-ai-api');
    expect(api.publicClient).toBe(false);
    expect(api.attributes?.['standard.token.exchange.enabled']).toBe('true');
    expect(api.defaultClientScopes).toEqual(
      expect.arrayContaining(['mcp-hr', 'mcp-jira', 'mcp-slack']),
    );
  });

  it('every role can reach the three MCP servers, which themselves allow no login', () => {
    for (const role of realm.roles.realm) {
      expect(role.composites.client, role.name).toEqual({
        'mcp-hr': ['caller'],
        'mcp-jira': ['caller'],
        'mcp-slack': ['caller'],
      });
    }
    for (const id of ['mcp-hr', 'mcp-jira', 'mcp-slack']) {
      expect(client(id)).toMatchObject({ bearerOnly: true, standardFlowEnabled: false });
    }
  });

  it('puts the roles in a flat `roles` claim', () => {
    const mapper = realm.clientScopes
      .find((s) => s.name === 'acme-identity')
      ?.protocolMappers?.find((m) => m.protocolMapper === 'oidc-usermodel-realm-role-mapper');
    expect(mapper?.config).toMatchObject({ 'claim.name': 'roles', multivalued: 'true' });
  });
});
