import { describe, expect, it } from 'vitest';
import { DocumentFormatError } from './rag.errors.js';
import { parseDocument } from './rag.frontmatter.js';

const doc = (front: string, body = '# Hi\n\nText.') => `---\n${front}\n---\n${body}`;

describe('parseDocument', () => {
  it('reads title, roles and body', () => {
    expect(parseDocument(doc('title: Leave Policy\nacl_roles: [employee, hr]'), 'a.md')).toEqual({
      title: 'Leave Policy',
      aclRoles: ['employee', 'hr'],
      body: '# Hi\n\nText.',
    });
  });

  it('accepts Windows line endings and a byte-order mark, and removes duplicate roles', () => {
    const raw = '﻿---\r\ntitle: A\r\nacl_roles: [hr, hr]\r\n---\r\nBody';
    expect(parseDocument(raw, 'a.md')).toEqual({ title: 'A', aclRoles: ['hr'], body: 'Body' });
  });

  it.each([
    ['no frontmatter', '# Just text', /missing frontmatter/],
    ['invalid YAML', doc('title: [oops'), /not valid YAML/],
    ['missing title', doc('acl_roles: [hr]'), /title/],
    ['missing roles', doc('title: A'), /acl_roles/],
    ['empty roles', doc('title: A\nacl_roles: []'), /at least one role/],
    ['unknown role', doc('title: A\nacl_roles: [ceo]'), /acl_roles/],
    ['empty body', doc('title: A\nacl_roles: [hr]', '\n  \n'), /no content/],
  ])('rejects %s, naming the file', (_name, raw, message) => {
    expect(() => parseDocument(raw, 'policies/a.md')).toThrow(DocumentFormatError);
    expect(() => parseDocument(raw, 'policies/a.md')).toThrow(/^policies\/a\.md: /);
    expect(() => parseDocument(raw, 'policies/a.md')).toThrow(message);
  });
});
