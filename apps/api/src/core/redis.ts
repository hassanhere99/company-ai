import { Redis } from 'ioredis';

export function createRedis(url: string): Redis {
  // Fail commands fast instead of queueing them forever when Redis is down.
  return new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: false });
}

export type { Redis };
