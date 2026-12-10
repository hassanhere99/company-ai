import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Redis } from '../../core/redis.js';
import { canonicalJson } from './tools.output.js';
import type { ConsumeResult, PendingActions, PendingSave } from './tools.types.js';

/** How long we remember that an action was used, so a second click says "already used", not "gone". */
const USED_MARKER_TTL_SECONDS = 3600;

const StoredSchema = z.object({
  userId: z.string(),
  conversationId: z.string(),
  tool: z.string(),
  /** sha256 of the canonical arguments at the time the human was asked. */
  argsHash: z.string(),
  args: z.record(z.string(), z.unknown()),
  payload: z.unknown(),
});

export const hashArgs = (args: Record<string, unknown>): string =>
  createHash('sha256').update(canonicalJson(args)).digest('hex');

/**
 * Do this in ONE Redis step: look the action up, check it is this user's, delete it, remember it
 * was used. Redis runs a script without interleaving other commands, so two concurrent confirms
 * cannot both get the action. (GETDEL alone would also be atomic, but could not refuse someone
 * else's id without destroying the owner's action.)
 *   KEYS[1] pending key, KEYS[2] used-marker key; ARGV[1] user id, ARGV[2] marker TTL.
 * Returns the stored JSON, the string "used", or nil.
 */
const CONSUME_SCRIPT = `
local stored = redis.call('GET', KEYS[1])
if not stored then
  if redis.call('GET', KEYS[2]) == ARGV[1] then return 'used' end
  return false
end
local ok, parsed = pcall(cjson.decode, stored)
if not ok or parsed.userId ~= ARGV[1] then return false end
redis.call('DEL', KEYS[1])
redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2])
return stored
`;

export function createPendingActions({
  redis,
  ttlSeconds,
  now = () => new Date(),
  onTampered,
}: {
  redis: Redis;
  ttlSeconds: number;
  now?: () => Date;
  /** Called when a stored action no longer matches its own hash (someone edited Redis). */
  onTampered: (actionId: string) => void;
}): PendingActions {
  const pendingKey = (id: string) => `tools:pending:${id}`;
  const usedKey = (id: string) => `tools:used:${id}`;

  return {
    async create(action: PendingSave) {
      const actionId = randomUUID();
      const stored = {
        userId: action.userId,
        conversationId: action.conversationId,
        tool: action.tool,
        argsHash: hashArgs(action.args),
        args: action.args,
        payload: action.payload,
      };
      await redis.set(pendingKey(actionId), JSON.stringify(stored), 'EX', ttlSeconds);
      return { actionId, expiresAt: new Date(now().getTime() + ttlSeconds * 1000) };
    },

    async peek(actionId: string, userId: string) {
      const raw = await redis.get(pendingKey(actionId));
      if (!raw) return undefined;
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        return undefined;
      }
      const parsed = StoredSchema.safeParse(json);
      if (!parsed.success || parsed.data.userId !== userId) return undefined;
      return { conversationId: parsed.data.conversationId };
    },

    async consume(actionId: string, userId: string): Promise<ConsumeResult> {
      const raw = (await redis.eval(
        CONSUME_SCRIPT,
        2,
        pendingKey(actionId),
        usedKey(actionId),
        userId,
        String(USED_MARKER_TTL_SECONDS),
      )) as string | null;

      if (raw === null) return { status: 'not_found' };
      if (raw === 'used') return { status: 'already_used' };

      const parsed = StoredSchema.safeParse(JSON.parse(raw));
      // The action is already consumed here, so a bad record is simply refused, never executed.
      if (!parsed.success || hashArgs(parsed.data.args) !== parsed.data.argsHash) {
        onTampered(actionId);
        return { status: 'not_found' };
      }
      const { userId: owner, conversationId, tool, args, payload } = parsed.data;
      return {
        status: 'ok',
        action: { actionId, userId: owner, conversationId, tool, args, payload },
      };
    },
  };
}
