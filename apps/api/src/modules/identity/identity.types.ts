import type { Role } from '@company-ai/contracts';

export interface CurrentUser {
  /** The token's `sub`: stable, printable ASCII, safe as a database or Redis key. */
  id: string;
  /**
   * Display name, used to address the user in the system prompt. Normalised where it enters the
   * system (see `normaliseDisplayName`): one short line, no control characters, no braces.
   */
  name: string;
  /** Work email, lower-cased and validated. Empty if the token has none. */
  email: string;
  /** Known roles only. Decide which documents and tools the user may use. Empty means none. */
  roles: Role[];
  /**
   * The raw access token of THIS request (empty in dev mode). Only for the token exchange with the
   * MCP servers: never log it, store it, or put it in a pending action.
   */
  token: string;
}
