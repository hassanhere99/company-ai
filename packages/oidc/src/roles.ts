import { ROLES, type Role } from '@company-ai/contracts';

const KNOWN: ReadonlySet<string> = new Set(ROLES);

/**
 * Roles from a token claim, intersected with the roles Acme knows. The identity provider also puts
 * its own roles in the token (`default-roles-acme`, `offline_access`, ...) and a misconfigured
 * realm could add anything: only a role that `ROLES` lists survives, each once. A claim that is not
 * a list of strings gives no roles at all (least privilege).
 */
export function knownRoles(claim: unknown): Role[] {
  if (!Array.isArray(claim)) return [];
  const found = new Set<Role>();
  for (const role of claim as unknown[]) {
    if (typeof role === 'string' && KNOWN.has(role)) found.add(role as Role);
  }
  return ROLES.filter((r) => found.has(r));
}
