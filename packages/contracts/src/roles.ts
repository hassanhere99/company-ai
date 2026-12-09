import { z } from 'zod';

/**
 * The roles an Acme user can have. Documents list which roles may read them (`acl_roles`) and,
 * from layer 5, the token carries the caller's role. One list, defined here.
 */
export const ROLES = ['intern', 'employee', 'hr', 'admin'] as const;
export const RoleSchema = z.enum(ROLES);
export type Role = z.infer<typeof RoleSchema>;
