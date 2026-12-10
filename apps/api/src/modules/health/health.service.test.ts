import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TEST_DATABASE_URL, TEST_REDIS_URL } from '../../../test/test-env.js';
import { createDb } from '../../core/db.js';
import { createHttpApp } from '../../core/http.js';
import { createLogger } from '../../core/logger.js';
import { createRedis } from '../../core/redis.js';
import { createHealthRoutes, createHealthService } from './index.js';

const ok = () => Promise.resolve();
const down = (message: string) => () => {
  return Promise.reject(new Error(message));
};

describe('health service (fake probes)', () => {
  it('reports ok when every dependency is up', async () => {
    const report = await createHealthService({ checks: { database: ok, redis: ok } }).check();
    expect(report.status).toBe('ok');
    expect(report.checks.database?.ok).toBe(true);
    expect(report.checks.redis?.ok).toBe(true);
  });

  it('reports down with the failing dependency named when the database is down', async () => {
    const report = await createHealthService({
      checks: { database: down('connection refused'), redis: ok },
    }).check();
    expect(report.status).toBe('down');
    expect(report.checks.database).toMatchObject({ ok: false, error: 'connection refused' });
    expect(report.checks.redis?.ok).toBe(true);
  });

  it('reports down when redis is down', async () => {
    const report = await createHealthService({
      checks: { database: ok, redis: down('ECONNREFUSED') },
    }).check();
    expect(report.status).toBe('down');
    expect(report.checks.redis).toMatchObject({ ok: false, error: 'ECONNREFUSED' });
  });

  it('treats a hung probe as down instead of hanging the endpoint', async () => {
    const hang = () => new Promise<void>(() => undefined);
    const report = await createHealthService({
      checks: { database: hang, redis: ok },
      timeoutMs: 20,
    }).check();
    expect(report.status).toBe('down');
    expect(report.checks.database?.error).toMatch(/timed out/);
  });
});

describe('optional checks', () => {
  const failing = () => Promise.resolve({ ok: false, detail: { hr: { ok: false } } });

  it('degrades, not down, when only an optional check fails, and keeps its detail', async () => {
    const report = await createHealthService({
      checks: { database: ok, mcp: failing },
      optional: ['mcp'],
    }).check();
    expect(report.status).toBe('degraded');
    expect(report.checks.mcp).toMatchObject({ ok: false, detail: { hr: { ok: false } } });
  });

  it('is down when a required check fails, even if an optional one also fails', async () => {
    const report = await createHealthService({
      checks: { database: down('x'), mcp: failing },
      optional: ['mcp'],
    }).check();
    expect(report.status).toBe('down');
  });

  it('serves a degraded service as 200 with the per-server detail, never the error text', async () => {
    const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
    const app = createHttpApp(logger);
    app.route(
      '/health',
      createHealthRoutes(
        createHealthService({ checks: { database: ok, mcp: failing }, optional: ['mcp'] }),
      ),
    );
    const res = await app.request('/health/ready');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: 'degraded',
      checks: {
        database: { ok: true, latencyMs: expect.any(Number) as number },
        mcp: { ok: false, latencyMs: expect.any(Number) as number, detail: { hr: { ok: false } } },
      },
    });
  });
});

describe('health HTTP routes', () => {
  const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
  const buildApp = (checks: Parameters<typeof createHealthService>[0]['checks']) => {
    const app = createHttpApp(logger);
    app.route('/health', createHealthRoutes(createHealthService({ checks })));
    return app;
  };

  it('GET /health/ready returns 200 when up', async () => {
    const res = await buildApp({ database: ok, redis: ok }).request('/health/ready');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toBeTruthy();
  });

  it('GET /health/ready returns 503 naming the failing dependency but not the error text', async () => {
    const res = await buildApp({
      database: ok,
      redis: down('connect ECONNREFUSED 10.0.0.5:6379'),
    }).request('/health/ready');
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).not.toContain('ECONNREFUSED');
    expect(text).not.toContain('10.0.0.5');
    const body = JSON.parse(text) as {
      status: string;
      checks: Record<string, Record<string, unknown>>;
    };
    expect(body.status).toBe('down');
    expect(body.checks.redis).toMatchObject({ ok: false });
    expect(body.checks.redis).not.toHaveProperty('error');
    expect(body.checks.database).toMatchObject({ ok: true });
  });

  it('GET /health/live stays 200 and calls no dependency even when all are down', async () => {
    const probe = vi.fn(down('boom'));
    const res = await buildApp({ database: probe, redis: probe }).request('/health/live');
    expect(res.status).toBe(200);
    expect(probe).not.toHaveBeenCalled();
  });
});

describe('health against real Postgres and Redis', () => {
  const { db, close } = createDb(TEST_DATABASE_URL);
  const redis = createRedis(TEST_REDIS_URL);
  // The client connects in the background and, with the offline queue off, a command sent before
  // it is ready fails at once. Wait for it, or the test is a race against the TCP handshake.
  beforeAll(async () => {
    if (redis.status !== 'ready') await new Promise((resolve) => redis.once('ready', resolve));
  });
  afterAll(async () => {
    redis.disconnect();
    await close();
  });

  it('is ok when both are reachable, and the vector extension is installed', async () => {
    const report = await createHealthService({
      checks: {
        database: async () => void (await db.execute(sql`select 1`)),
        redis: async () => void (await redis.ping()),
      },
    }).check();
    expect(report.status).toBe('ok');

    const ext = await db.execute(sql`select extname from pg_extension where extname = 'vector'`);
    expect(ext).toHaveLength(1);
  });

  it('is down when Redis is unreachable', async () => {
    const dead = createRedis('redis://localhost:1');
    dead.on('error', () => undefined);
    const report = await createHealthService({
      checks: { redis: async () => void (await dead.ping()) },
      timeoutMs: 1000,
    }).check();
    dead.disconnect();
    expect(report.status).toBe('down');
    expect(report.checks.redis?.ok).toBe(false);
  });
});
