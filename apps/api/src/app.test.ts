import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SseEventSchema } from '@company-ai/contracts';
import { afterAll, describe, expect, it } from 'vitest';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from '../test/test-env.js';
import { createApp } from './app.js';
import { loadConfig } from './core/config.js';
import { createLogger } from './core/logger.js';

const webDir = await mkdtemp(join(tmpdir(), 'web-'));
await writeFile(join(webDir, 'index.html'), '<title>chat page</title>');

const config = loadConfig({
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DATABASE_URL: TEST_DATABASE_URL,
  REDIS_URL: TEST_REDIS_URL,
  LLM_PROVIDER: 'fake',
  DEV_USER_ID: 'app-test-user',
  PROMPTS_DIR: fileURLToPath(new URL('./modules/prompts/templates', import.meta.url)),
  WEB_DIR: webDir,
});
const api = createApp(config, createLogger(config));
afterAll(() => api.close());

describe('composition root', () => {
  it('serves the chat page at / from WEB_DIR', async () => {
    const res = await api.app.request('/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('chat page');
  });

  it('does not let the static handler shadow API routes', async () => {
    expect((await api.app.request('/health/live')).status).toBe(200);
    expect((await api.app.request('/chat')).status).toBe(404); // GET /chat: not a route
  });

  it('answers POST /chat end to end with the fake provider chosen by config', async () => {
    const res = await api.app.request('/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hello there' }),
    });
    const body = await res.text();
    const last = body.trim().split('\n\n').at(-1) ?? '';
    expect(last).toContain('event: done');
    const data = JSON.parse(last.split('\n')[1]?.slice(6) ?? '{}') as unknown;
    expect(SseEventSchema.safeParse({ event: 'done', data }).success).toBe(true);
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
