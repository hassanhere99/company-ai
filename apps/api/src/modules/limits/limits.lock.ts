import { randomUUID } from 'node:crypto';
import type { Redis } from '../../core/redis.js';

/** Delete the lock only if it is still ours (the stored value is our token). */
const RELEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

/** Push the expiry out, only if the lock is still ours. */
const EXTEND_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return 0
`;

export interface Lock {
  /**
   * Keep the lock alive while the work goes on (extends it every third of its lifetime). Without
   * it the lock simply expires after its TTL, which is what frees a lock whose owner crashed.
   */
  keepAlive(): void;
  /** Free the lock if it is still ours. Safe to call twice, and after the lock expired. */
  release(): Promise<void>;
}

/**
 * `SET key token NX PX ttl`: the first caller gets the lock, everyone else gets `undefined` until it
 * is released or expires. The token makes the release safe: a holder whose lock expired cannot free
 * the lock that someone else took in the meantime.
 */
export function createLockManager({
  redis,
  ttlMs,
  onHeartbeatError,
}: {
  redis: Redis;
  ttlMs: number;
  onHeartbeatError: (err: unknown) => void;
}) {
  return {
    async acquire(key: string): Promise<Lock | undefined> {
      const token = randomUUID();
      const ok = await redis.set(key, token, 'PX', ttlMs, 'NX');
      if (ok !== 'OK') return undefined;

      let timer: NodeJS.Timeout | undefined;
      const stop = () => {
        if (timer) clearInterval(timer);
        timer = undefined;
      };
      return {
        keepAlive() {
          if (timer) return;
          timer = setInterval(
            () => {
              redis.eval(EXTEND_SCRIPT, 1, key, token, String(ttlMs)).then(
                (extended) => {
                  if (extended === 0) stop(); // it expired or was taken: nothing left to keep
                },
                (err: unknown) => onHeartbeatError(err),
              );
            },
            Math.max(10, Math.floor(ttlMs / 3)),
          );
          timer.unref();
        },
        async release() {
          stop();
          await redis.eval(RELEASE_SCRIPT, 1, key, token);
        },
      };
    },
  };
}
