export interface CurrentUser {
  id: string;
  /** Display name, used to address the user in the system prompt. */
  name: string;
  /**
   * Work email. The MCP servers know people by it. Lower-case, validated where it enters the system
   * (config now, the token in layer 5), so it is safe to send in a header.
   */
  email: string;
  /** Roles that decide which documents the user may read. Empty means none. */
  roles: string[];
}
