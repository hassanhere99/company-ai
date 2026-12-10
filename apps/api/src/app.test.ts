import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SseEventSchema } from '@company-ai/contracts';
import { startTestIssuer } from '@company-ai/oidc/testkit';
import { afterAll, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from '../test/test-env.js';
import { createApp, createIngestApp } from './app.js';
import { loadConfig } from './core/config.js';
import { createLogger } from './core/logger.js';

const webDir = await mkdtemp(join(tmpdir(), 'web-'));
await writeFile(join(webDir, 'index.html'), '<title>chat page</title>');

const idp = await startTestIssuer();
const token = await idp.userToken({
  sub: 'app-test-user',
  name: 'App Test',
  email: 'app.test@acme.test',
  roles: ['employee'],
});
const auth = { authorization: `Bearer ${token}` };

const config = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: TEST_DATABASE_URL,
  REDIS_URL: TEST_REDIS_URL,
  LLM_PROVIDER: 'fake',
  RAG_MIN_SCORE: '0.25', // the fake embedder scores lower than a real model
  AUTH_MODE: 'oidc',
  OIDC_ISSUER: idp.issuer,
  PROMPTS_DIR: fileURLToPath(new URL('./modules/prompts/templates', import.meta.url)),
  RBAC_FILE: fileURLToPath(new URL('./modules/auth/rbac.yaml', import.meta.url)),
  WEB_DIR: webDir,
});
const api = createApp(config, createLogger(config));
afterAll(async () => {
  await api.close();
  await idp.close();
});

describe('composition root', () => {
  it('serves the chat page at / from WEB_DIR', async () => {
    const res = await api.app.request('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('chat page');
  });

  it('does not let the static handler shadow API routes', async () => {
    expect((await api.app.request('/health/live')).status).toBe(200);
    expect((await api.app.request('/chat', { headers: auth })).status).toBe(404); // GET /chat: not a route
  });

  it('answers POST /chat end to end with the fake provider chosen by config', async () => {
    const res = await api.app.request('/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ message: 'hello there' }),
    });
    const body = await res.text();
    const last = body.trim().split('\n\n').at(-1) ?? '';
    expect(last).toContain('event: done');
    const data = JSON.parse(last.split('\n')[1]?.slice(6) ?? '{}') as unknown;
    expect(SseEventSchema.safeParse({ event: 'done', data }).success).toBe(true);
  });

  it('answers from the ingested documents, with citations first', async () => {
    const ingest = createIngestApp(config);
    try {
      const docs = fileURLToPath(new URL('../../../infra/docs', import.meta.url));
      const summary = await ingest.rag.ingest(docs);
      expect(summary.failed).toEqual([]);
      // Vectors are stamped `<provider>:<model>`: the same app pointed at Ollama must refuse them.
      const other = createIngestApp({ ...config, LLM_PROVIDER: 'ollama' });
      try {
        await expect(other.rag.retrieve('sick leave', { roles: ['employee'] })).rejects.toThrow(
          /"fake:nomic-embed-text".*"ollama:nomic-embed-text"/,
        );
      } finally {
        await other.close();
      }
    } finally {
      await ingest.close();
    }
    const res = await api.app.request('/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify({ message: 'how many sick leaves do I get' }),
    });
    const events = (await res.text())
      .trim()
      .split('\n\n')
      .map((b) => /^event: (.*)$/m.exec(b)?.[1]);
    expect(events[0]).toBe('citation');
    expect(events.at(-1)).toBe('done');
  });

  it('protects /chat: no token is a 401, and the health endpoints stay open', async () => {
    const res = await api.app.request('/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hello' }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/^Bearer/);
    expect((await api.app.request('/health/live')).status).toBe(200);
  });

  it('serves the usage summary to a verified admin and to nobody else', async () => {
    const adminToken = await idp.userToken({
      sub: 'app-test-admin',
      name: 'Admin',
      email: 'admin@acme.test',
      roles: ['admin'],
    });
    const asAdmin = await api.app.request('/admin/usage/summary', {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(asAdmin.status).toBe(200);
    const summary = (await asAdmin.json()) as { cache: { hitRate: number } };
    expect(typeof summary.cache.hitRate).toBe('number');
    expect((await api.app.request('/admin/usage/summary', { headers: auth })).status).toBe(403);
    expect((await api.app.request('/admin/usage/summary')).status).toBe(401);
  });

  it('counts a repeated greeting as a cache hit in the admin summary, and replays it flagged cached', async () => {
    const adminToken = await idp.userToken({
      sub: 'app-test-admin',
      name: 'Admin',
      email: 'admin@acme.test',
      roles: ['admin'],
    });
    const summaryNow = async () => {
      const res = await api.app.request('/admin/usage/summary', {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      return (await res.json()) as { cache: { exact: number; misses: number } };
    };
    const ask = async (sub: string) => {
      const who = await idp.userToken({
        sub,
        name: 'Zaheer Qureshi',
        email: `${sub}@acme.test`,
        roles: ['employee'],
      });
      const res = await api.app.request('/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${who}` },
        body: JSON.stringify({ message: `hi ${suffix}` }),
      });
      return await res.text();
    };
    const suffix = `there-${Date.now()}`; // a greeting nobody has said before
    const before = await summaryNow();

    const first = await ask('app-test-hi-1');
    const second = await ask('app-test-hi-2');

    expect(first).toContain('"cached":false');
    expect(second).toContain('"cached":true');
    const after = await summaryNow();
    expect(after.cache.misses - before.cache.misses).toBe(1);
    expect(after.cache.exact - before.cache.exact).toBe(1);
  });

  it('refuses to build the app with AUTH_MODE=dev in production, even if loadConfig was bypassed', () => {
    expect(() =>
      createApp({ ...config, AUTH_MODE: 'dev', NODE_ENV: 'production' }, createLogger(config)),
    ).toThrow(/AUTH_MODE=dev is not allowed when NODE_ENV=production/);
  });

  it('runs in dev mode outside production: no token needed, one fixed user', async () => {
    const dev = createApp({ ...config, AUTH_MODE: 'dev' }, createLogger(config));
    try {
      const res = await dev.app.request('/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'hello there' }),
      });
      expect(res.status).toBe(200);
      await res.text();
    } finally {
      await dev.close();
    }
  });

  it('refuses to start when rbac.yaml names a tool that does not exist', async () => {
    const bad = join(webDir, 'rbac.yaml');
    await writeFile(
      bad,
      'roles:\n  intern: [hr.get_salry]\n  employee: []\n  hr: []\n  admin: []\n',
    );
    expect(() => createApp({ ...config, RBAC_FILE: bad }, createLogger(config))).toThrow(
      /unknown tool "hr.get_salry"/,
    );
  });

  it('refuses to start when the active prompt template is missing', () => {
    expect(() =>
      createApp({ ...config, SYSTEM_PROMPT_VERSION: 'v404' }, createLogger(config)),
    ).toThrow(/system\.v404\.md/);
  });

  it('does not serve static files when WEB_DIR is unset', async () => {
    const bare = createApp({ ...config, WEB_DIR: undefined }, createLogger(config));
    expect((await bare.app.request('/')).status).toBe(404);
    await bare.close();
  });
});
