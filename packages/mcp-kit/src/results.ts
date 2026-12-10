import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Caller } from './mcp-app.js';

/**
 * A failure the model may read: a business rule ("end date is before start date"). The message is
 * written for that purpose, so it is returned as the tool result. Anything else that is thrown is
 * logged and replaced by a generic message.
 */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export function jsonResult(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

export function errorResult(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

/** Run a tool body: its value becomes the JSON result, a `ToolError` becomes an error result. */
export async function runTool(
  body: () => Promise<unknown>,
  onUnexpected: (err: unknown) => void,
): Promise<CallToolResult> {
  try {
    return jsonResult(await body());
  } catch (err) {
    if (err instanceof ToolError) return errorResult(err.message);
    onUnexpected(err);
    return errorResult('The tool failed because of an internal error. Try again later.');
  }
}

/** The caller's email, for tools that act on "me". The API's discovery token carries none. */
export function requireCallerEmail(caller: Caller): string {
  if (!caller.email)
    throw new ToolError(
      'This tool needs to know who is asking, and the access token carries no user.',
    );
  return caller.email;
}
