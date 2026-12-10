import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ERROR_KIND_META_KEY, FORBIDDEN_KIND } from '@company-ai/contracts';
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

/**
 * The caller is not allowed to do this. Thrown by the service layer, where the rules live. The
 * message is shown to the model, so it must say nothing about whether the target exists.
 */
export class ForbiddenError extends ToolError {
  constructor(message = 'Forbidden: you are not allowed to do this.') {
    super(message);
    this.name = 'ForbiddenError';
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
    if (err instanceof ForbiddenError) {
      return { ...errorResult(err.message), _meta: { [ERROR_KIND_META_KEY]: FORBIDDEN_KIND } };
    }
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

/** True when the caller has at least one of `roles`. */
export function callerHasRole(caller: Caller, ...roles: Caller['roles']): boolean {
  return roles.some((role) => caller.roles.includes(role));
}
