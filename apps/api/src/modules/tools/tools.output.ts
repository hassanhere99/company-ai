import type { ToolFailure } from './tools.types.js';

/** Cut tool output to `max` characters and say so, so the model knows the data is incomplete. */
export function capOutput(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[output truncated: ${text.length - max} more characters not shown]`;
}

interface ContentPart {
  type: string;
  text?: string;
}

/** The text of an MCP tool result. Non-text parts (images, files) are not sent to the model. */
export function textOf(content: readonly ContentPart[]): string {
  const parts = content.map((part) =>
    part.type === 'text' && typeof part.text === 'string'
      ? part.text
      : '[non-text content omitted]',
  );
  return parts.join('\n');
}

/**
 * What the CLIENT is told about a tool result. Never the data itself: it can hold salaries or
 * personal details, and the model's answer is where the user reads them. Failures are named
 * generally; the detail goes to the model, which can recover from it.
 */
export function summarize(
  isError: boolean,
  failure: ToolFailure | undefined,
  chars: number,
): string {
  if (!isError) return `Completed (${chars} characters returned).`;
  switch (failure) {
    case 'unknown_tool':
      return 'The assistant asked for a tool that does not exist.';
    case 'invalid_arguments':
      return 'The assistant sent invalid arguments.';
    case 'forbidden':
      return 'You are not allowed to use this tool.';
    case 'timeout':
      return 'The tool took too long to answer.';
    case 'unavailable':
      return 'The tool is not available right now.';
    default:
      return 'The tool reported an error.';
  }
}

/** Sorted-key JSON, so equal arguments always hash the same whatever order the model wrote them in. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** `key=value` pairs, each value cut to 120 characters, for the confirmation card. */
export function summarizeArgs(args: Record<string, unknown>): string {
  const pairs = Object.entries(args).map(([key, value]) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return `${key}=${text.length > 120 ? `${text.slice(0, 120)}...` : text}`;
  });
  const joined = pairs.join(', ');
  return joined.length > 500 ? `${joined.slice(0, 500)}...` : joined;
}
