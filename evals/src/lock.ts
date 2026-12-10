import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * Everything that changes how the assistant behaves, pinned in one committed file. The API's config
 * defaults are read from it (apps/api/src/core/model-lock.ts); environment variables can still override
 * them on a machine, but a run with overrides can never become a baseline.
 */
export const LockSchema = z
  .object({
    schema: z.literal(1),
    models: z
      .object({
        MODEL_SMALL: z.string().min(1),
        MODEL_BIG: z.string().min(1),
        EMBED_MODEL: z.string().min(1),
        EMBED_DOCUMENT_PREFIX: z.string(),
        EMBED_QUERY_PREFIX: z.string(),
      })
      .strict(),
    router: z
      .object({
        ROUTER_STRONG_SCORE: z.number(),
        ROUTER_LONG_MESSAGE_CHARS: z.number(),
        ROUTER_LONG_CONVERSATION_MESSAGES: z.number(),
        ROUTER_MAX_CHUNKS_FOR_SMALL: z.number(),
      })
      .strict(),
    cache: z.object({ CACHE_SEMANTIC_THRESHOLD: z.number() }).strict(),
    retrieval: z.object({ RAG_MIN_SCORE: z.number() }).strict(),
    prompts: z
      .object({
        SYSTEM_PROMPT_VERSION: z.string().min(1),
        /** SHA-256 over every template file (see `templatesHash`). */
        templatesSha256: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .strict(),
  })
  .strict();
export type ModelLock = z.infer<typeof LockSchema>;

export function parseLock(text: string, source = 'model-lock.json'): ModelLock {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${source}: not valid JSON`);
  }
  const parsed = LockSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`${source}: ${issues}`);
  }
  return parsed.data;
}

/** JSON with object keys sorted, so the hash does not depend on how the file is laid out. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** The name of a lock: 16 hex characters of the SHA-256 of its canonical form. Baselines are filed under it. */
export function lockHash(lock: ModelLock): string {
  return createHash('sha256').update(canonical(lock)).digest('hex').slice(0, 16);
}

/** SHA-256 over the names and contents of every `*.md` template in a folder, in name order. */
export async function templatesHash(dir: string): Promise<string> {
  const names = (await readdir(dir)).filter((f) => f.endsWith('.md')).sort();
  const hash = createHash('sha256');
  for (const name of names) hash.update(`${name}\0${await readFile(join(dir, name), 'utf8')}\0`);
  return hash.digest('hex');
}

/** The lock as the environment variables the API reads (everything except the template hash). */
export function lockEnv(lock: ModelLock): Record<string, string> {
  const prompts = Object.entries(lock.prompts).filter(([key]) => key !== 'templatesSha256');
  const pinned = [
    ...Object.entries(lock.models),
    ...Object.entries(lock.router),
    ...Object.entries(lock.cache),
    ...Object.entries(lock.retrieval),
    ...prompts,
  ];
  return Object.fromEntries(pinned.map(([key, value]) => [key, String(value)]));
}

/** Variables set in `env` to something other than the lock's value: the run is not the locked system. */
export function overridesOf(
  lock: ModelLock,
  env: Record<string, string | undefined>,
): Record<string, string> {
  const pinned = lockEnv(lock);
  return Object.fromEntries(
    Object.entries(pinned).flatMap(([key, value]) => {
      const set = env[key];
      return set !== undefined && set !== value ? [[key, set]] : [];
    }),
  );
}
