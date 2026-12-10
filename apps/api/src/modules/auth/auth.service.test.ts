import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MCP_TOOL_ARGS, ROLES } from '@company-ai/contracts';
import { describe, expect, it } from 'vitest';
import { RbacConfigError, createAuthService } from './index.js';

const shipped = fileURLToPath(new URL('./rbac.yaml', import.meta.url));
const dir = mkdtempSync(join(tmpdir(), 'rbac-'));
let n = 0;
function file(content: string): string {
  const path = join(dir, `rbac-${n++}.yaml`);
  writeFileSync(path, content);
  return path;
}
const allRoles = (patch: Record<string, string[]> = {}) =>
  `roles:\n${Object.entries({
    intern: [],
    employee: [],
    hr: [],
    admin: [],
    ...patch,
  })
    .map(([r, t]) => `  ${r}: [${t.join(', ')}]`)
    .join('\n')}\n`;

describe('the shipped rbac.yaml', () => {
  const auth = createAuthService({ rbacFile: shipped });

  it('loads, and lists every tool the contracts know for admin', () => {
    for (const tool of Object.keys(MCP_TOOL_ARGS))
      expect(auth.canUse(['admin'], tool), tool).toBe(true);
  });

  it("keeps hr.get_salary (anyone's pay) away from interns and employees", () => {
    expect(auth.canUse(['intern'], 'hr.get_salary')).toBe(false);
    expect(auth.canUse(['employee'], 'hr.get_salary')).toBe(false);
    expect(auth.canUse(['hr'], 'hr.get_salary')).toBe(true);
  });

  it('lets everyone read their OWN salary and use the everyday tools', () => {
    for (const role of ROLES) {
      for (const tool of ['hr.get_my_salary', 'hr.get_leave_balance', 'jira.create_ticket']) {
        expect(auth.canUse([role], tool), `${role} ${tool}`).toBe(true);
      }
    }
  });

  it('gives several roles the union, and no or unknown roles nothing', () => {
    expect(auth.canUse(['intern', 'hr'], 'hr.get_salary')).toBe(true);
    expect(auth.canUse([], 'hr.get_my_salary')).toBe(false);
    expect(auth.canUse(['superuser' as never], 'hr.get_my_salary')).toBe(false);
    expect(auth.canUse(['admin'], 'hr.delete_everything')).toBe(false);
  });
});

describe('rbac.yaml validation is a startup error', () => {
  const load = (content: string) => () => createAuthService({ rbacFile: file(content) });

  it('accepts a valid file', () => {
    expect(
      createAuthService({ rbacFile: file(allRoles({ hr: ['hr.get_salary'] })) }).canUse(
        ['hr'],
        'hr.get_salary',
      ),
    ).toBe(true);
  });

  it('rejects an unknown tool, naming it and the role', () => {
    expect(load(allRoles({ hr: ['hr.get_salry'] }))).toThrow(
      /role "hr": unknown tool "hr.get_salry"/,
    );
  });

  it('rejects an unknown role', () => {
    expect(load(allRoles() + '  ceo: []\n')).toThrow(/unknown role "ceo"/);
  });

  it('rejects a missing role and a duplicate tool', () => {
    expect(load('roles:\n  intern: []\n  employee: []\n  hr: []\n')).toThrow(
      /role "admin" is missing/,
    );
    expect(load(allRoles({ hr: ['hr.get_salary', 'hr.get_salary'] }))).toThrow(/listed twice/);
  });

  it('lists every problem at once', () => {
    try {
      load(allRoles({ intern: ['nope'], hr: ['nada'] }))();
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(RbacConfigError);
      expect((err as RbacConfigError).problems).toHaveLength(2);
    }
  });

  it.each([
    ['not YAML', ': : :\n\t- ['],
    ['the wrong shape', 'intern: [hr.get_salary]\n'],
    [
      'a tool that is not a string',
      'roles:\n  intern: [1]\n  employee: []\n  hr: []\n  admin: []\n',
    ],
    ['an empty file', ''],
  ])('rejects %s', (_name, content) => {
    expect(load(content)).toThrow(RbacConfigError);
  });

  it('rejects a missing file', () => {
    expect(() => createAuthService({ rbacFile: join(dir, 'nope.yaml') })).toThrow(/file not found/);
  });
});
