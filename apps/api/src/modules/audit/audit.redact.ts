const SECRET_KEY = /pass(word|phrase)?|secret|token|authorization|api[-_]?key|credential|cookie/i;
/** Free text the user wrote: personal and unbounded, so the log keeps its size, not its content. */
const FREE_TEXT_KEYS = new Set(['reason', 'description', 'text', 'summary', 'message', 'body']);
const MAX_STRING = 200;
const MAX_DEPTH = 4;

/**
 * What goes into the audit log in place of the tool's arguments. The log must answer "who asked for
 * what", for example whose salary was looked up (`employeeEmail` stays), without becoming a second
 * copy of everything people typed. So: values under secret-looking keys are dropped, free-text fields
 * keep only their length, other strings are cut at 200 characters, and nesting is limited.
 */
export function redactArgs(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return (value as unknown[]).map((v) => redactArgs(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, v]) => {
      if (SECRET_KEY.test(key)) return [key, '[redacted]'];
      if (FREE_TEXT_KEYS.has(key) && typeof v === 'string') {
        return [key, `[redacted: ${v.length} chars]`];
      }
      return [key, redactArgs(v, depth + 1)];
    }),
  );
}
