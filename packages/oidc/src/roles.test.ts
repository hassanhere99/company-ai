import { describe, expect, it } from 'vitest';
import { knownRoles } from './roles.js';

describe('knownRoles', () => {
  it('keeps the roles Acme knows, once each, in the canonical order', () => {
    expect(knownRoles(['admin', 'intern', 'admin'])).toEqual(['intern', 'admin']);
  });
  it('drops the identity provider own roles and unknown ones', () => {
    expect(knownRoles(['default-roles-acme', 'offline_access', 'ADMIN', 'hr'])).toEqual(['hr']);
  });
  it.each([[undefined], [null], ['admin'], [{ 0: 'admin' }], [[1, null, {}]]])(
    'gives no roles for %j',
    (claim) => {
      expect(knownRoles(claim)).toEqual([]);
    },
  );
});
