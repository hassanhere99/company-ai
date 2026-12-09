export interface CurrentUser {
  id: string;
  /** Display name, used to address the user in the system prompt. */
  name: string;
  /** Roles that decide which documents the user may read. Empty means none. */
  roles: string[];
}
