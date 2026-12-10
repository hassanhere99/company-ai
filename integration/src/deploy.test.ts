import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * We cannot run `docker build` here (CI does), but the properties the deployment doc promises are facts
 * about files, so they are checked as such: a refactor that publishes the database port, drops the
 * non-root user or forgets the prompt templates fails here, not in production.
 */
const repo = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const read = (path: string) => readFileSync(repo(path), 'utf8');

interface Service {
  image?: string;
  ports?: string[];
  restart?: string;
  env_file?: string | string[];
  environment?: Record<string, unknown>;
  deploy?: { resources?: { limits?: Record<string, string> } };
  command?: string[];
}
const compose = parse(read('infra/docker-compose.prod.yml'), { merge: true }) as {
  services: Record<string, Service>;
};
const services = compose.services;

const DOCKERFILES = ['api', 'mcp-hr', 'mcp-jira', 'mcp-slack'].map((app) => ({
  app,
  text: read(`apps/${app}/Dockerfile`),
}));

describe('production compose file', () => {
  it('publishes only Caddy (80, 443) and the Jaeger UI on this machine: no database, cache, model or app port', () => {
    const published = Object.entries(services).flatMap(([name, s]) =>
      (s.ports ?? []).map((p) => `${name}:${p}`),
    );
    expect(published.sort()).toEqual([
      'caddy:443:443',
      'caddy:80:80',
      'jaeger:127.0.0.1:16686:16686',
    ]);
  });

  it('restarts every long-running service, and runs migrations once, before the API', () => {
    for (const [name, s] of Object.entries(services)) {
      if (name === 'migrate') expect(s.restart, name).toBe('no');
      else expect(s.restart, name).toBe('unless-stopped');
    }
    expect(services.migrate?.command).toEqual(['node', 'dist/migrate.js']);
    expect(JSON.stringify(services.api)).toContain('service_completed_successfully');
  });

  it('limits memory everywhere and CPU and memory for Ollama', () => {
    for (const name of [
      'postgres',
      'redis',
      'ollama',
      'keycloak',
      'api',
      'mcp-hr',
      'mcp-jira',
      'mcp-slack',
    ]) {
      expect(services[name]?.deploy?.resources?.limits?.memory, name).toBeTruthy();
    }
    expect(services.ollama?.deploy?.resources?.limits?.cpus).toBeTruthy();
  });

  it('runs Keycloak in production mode behind the proxy, not start-dev, and does not import the dev realm', () => {
    const keycloak = services.keycloak;
    expect(keycloak?.command).toEqual(['start']);
    expect(keycloak?.environment).toMatchObject({
      KC_DB: 'postgres',
      KC_PROXY_HEADERS: 'xforwarded',
    });
    expect(JSON.stringify(keycloak)).not.toMatch(/import-realm|realm-acme|start-dev/);
  });

  it('takes every secret from an uncommitted env file, none from the compose file', () => {
    const secretKeys = Object.values(services).flatMap((s) =>
      Object.keys(s.environment ?? {}).filter((key) => /PASSWORD|SECRET/.test(key)),
    );
    expect(secretKeys).toEqual([]);
    const files = new Set(Object.values(services).flatMap((s) => [s.env_file ?? []].flat()));
    expect([...files].sort()).toEqual([
      './secrets/api.env',
      './secrets/keycloak.env',
      './secrets/mcp.env',
      './secrets/postgres.env',
      './secrets/redis.env',
    ]);
    const ignored = read('.gitignore');
    expect(ignored).toContain('infra/secrets/*.env');
    const committed = readdirSync(repo('infra/secrets'));
    for (const file of committed)
      expect(file === 'README.md' || file.endsWith('.env.example'), file).toBe(true);
    for (const file of files)
      expect(existsSync(repo(`infra/${String(file)}.example`)), String(file)).toBe(true);
  });

  it('has the API validate tokens issued for the public name but fetch keys over the private network', () => {
    expect(services.api?.environment).toMatchObject({
      NODE_ENV: 'production',
      AUTH_MODE: 'oidc',
      OIDC_ISSUER: 'https://${AUTH_DOMAIN}/realms/acme',
      OIDC_JWKS_URL: 'http://keycloak:8080/realms/acme/protocol/openid-connect/certs',
      OTEL_CAPTURE_CONTENT: 'false',
    });
  });
});

describe.each(DOCKERFILES)('apps/$app/Dockerfile', ({ app, text }) => {
  it('is multi-stage, installs from the lockfile, and ships a pruned production tree', () => {
    expect(text.match(/^FROM /gm)).toHaveLength(2);
    expect(text).toContain('pnpm install --frozen-lockfile');
    expect(text).toContain(`pnpm --filter @company-ai/${app} deploy --prod --legacy /out`);
    expect(text).toContain('COPY --from=build');
  });

  it('runs as the unprivileged node user, in production mode, from the bundle', () => {
    expect(text).toMatch(/^USER node$/m);
    expect(text).toContain('ENV NODE_ENV=production');
    expect(text).toContain('CMD ["node", "dist/main.js"]');
    expect(text).not.toMatch(/USER root/);
  });

  it('has a healthcheck that uses only Node, which the image certainly has', () => {
    expect(text).toMatch(/HEALTHCHECK[\s\S]*"node", "-e"/);
    expect(text.replace(/^#.*$/gm, '')).not.toMatch(/curl|wget/);
    expect(text).toContain('/health/live');
  });

  it('copies the migrations', () => {
    expect(text).toContain('/out/drizzle ./drizzle');
  });
});

describe('the web page login settings', () => {
  it('come from configuration at /config.js, not from a file someone must edit before a build', () => {
    expect(existsSync(repo('apps/web/config.js'))).toBe(false);
    expect(read('apps/api/src/app.ts')).toContain("app.get('/config.js'");
    expect(read('docs/DEPLOY.md')).not.toContain('apps/web/config.js');
  });
});

describe('the API image', () => {
  const api = DOCKERFILES[0]?.text ?? '';
  it('ships the prompt templates and the RBAC file where the config defaults look for them', () => {
    expect(api).toContain('./src/modules/prompts/templates');
    expect(api).toContain('./src/modules/auth/rbac.yaml');
    expect(existsSync(repo('apps/api/src/modules/prompts/templates/system.v3.md'))).toBe(true);
  });

  it('is built with the model lock available (the config defaults are read from it)', () => {
    expect(read('.dockerignore')).not.toMatch(/model-lock/);
    expect(read('.dockerignore')).not.toMatch(/^evals$/m);
  });
});
