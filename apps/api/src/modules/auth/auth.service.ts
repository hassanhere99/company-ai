import type { Role } from '@company-ai/contracts';
import { loadRbac, type RbacPolicy } from './auth.rbac.js';

export interface AuthService {
  /**
   * May a user with these roles be OFFERED this tool? True if any of their roles lists it. No roles,
   * or only roles this system does not know, mean no tools.
   *
   * This is a filter for the model's tool list (UX, least privilege). It is not authorization: the
   * MCP servers decide again from the caller's token.
   */
  canUse(roles: readonly Role[], tool: string): boolean;
}

/** Build from an already loaded policy (tests) ... */
export function createAuthServiceFromPolicy(policy: RbacPolicy): AuthService {
  return {
    canUse: (roles, tool) => roles.some((role) => policy.get(role)?.has(tool) === true),
  };
}

/** ... or from `rbac.yaml`. Throws `RbacConfigError` if the file is missing or wrong: a startup error. */
export function createAuthService({ rbacFile }: { rbacFile: string }): AuthService {
  return createAuthServiceFromPolicy(loadRbac(rbacFile));
}
