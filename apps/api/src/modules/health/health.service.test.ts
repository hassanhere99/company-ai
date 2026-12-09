import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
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

describe('GET /health (HTTP)', () => {
  const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
  const buildApp = (checks: Parameters<typeof createHealthService>[0]['checks']) => {
    const app = createHttpApp(logger);
    app.route('/health', createHealthRoutes(createHealthService({ checks })));
    return app;
  };

  it('returns 200 when up', async () => {
    const res = await buildApp({ database: ok, redis: ok }).request('/health');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-request-id')).toBeTruthy();
  });

  it('returns 503 with details when a dependency is down', async () => {
    const res = await buildApp({ database: ok, redis: down('boom') }).request('/health');
    expect(res.status).toBe(503);
    const body = (await res.json()) as {
      status: string;
      checks: Record<string, { error?: string }>;
    };
    expect(body.status).toBe('down');
    expect(body.checks.redis?.error).toBe('boom');
  });
});

describe('health against real Postgres and Redis', () => {
  const { db, close } = createDb(TEST_DATABASE_URL);
  const redis = createRedis(TEST_REDIS_URL);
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
