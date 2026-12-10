import { createHash } from 'node:crypto';
import type { ScopeParts } from './cache.types.js';

/** Bump when the layout of an entry or of this key changes: old entries then simply stop matching. */
const KEY_VERSION = 1;

/**
 * The scope key: sha256 over the roles (sorted, de-duplicated), the knowledge-base generation, the
 * prompt hash, the answer language and the model id. An entry is stored under it and found only by
 * an asker whose own scope key is identical.
 *
 * Every part is there for a reason: roles decide which documents the answer may come from (a cache
 * that ignored them would hand HR-only content to an intern), the generation changes when the
 * documents do, the prompt hash when the instructions do, the language because the answer is
 * written in the question's language, and the model because a different model is a different answer.
 */
export function scopeKey(parts: ScopeParts): string {
  const roles = [...new Set(parts.roles)].sort();
  return createHash('sha256')
    .update(
      JSON.stringify([
        KEY_VERSION,
        roles,
        parts.generation,
        parts.promptHash,
        parts.language,
        parts.model,
      ]),
    )
    .digest('hex');
}

/**
 * The text an exact-cache key is made from: NFKC, no invisible format characters, lower case, one
 * space between words, no punctuation at the end. "Hi!", " HI ", "hi..." and "Ｈｉ" are one question;
 * "hi there" is another.
 */
export function normaliseMessage(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/[\p{P}\s]+$/u, '');
}
