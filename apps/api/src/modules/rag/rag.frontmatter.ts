import { parse } from 'yaml';
import { DocumentFormatError } from './rag.errors.js';
import { FrontmatterSchema, type ParsedDocument } from './rag.types.js';

const FRONTMATTER = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** Split a markdown file into its validated frontmatter and its body. */
export function parseDocument(raw: string, sourcePath: string): ParsedDocument {
  const text = raw.replace(/^\uFEFF/, ''); // editors on Windows may add a byte-order mark
  const match = FRONTMATTER.exec(text);
  if (!match) {
    throw new DocumentFormatError(
      sourcePath,
      'missing frontmatter (a --- block with title and acl_roles)',
    );
  }

  let yaml: unknown;
  try {
    yaml = parse(match[1] ?? '');
  } catch {
    throw new DocumentFormatError(sourcePath, 'frontmatter is not valid YAML');
  }

  const result = FrontmatterSchema.safeParse(yaml);
  if (!result.success) {
    const problems = result.error.issues
      .map((i) => `${i.path.join('.') || 'frontmatter'}: ${i.message}`)
      .join('; ');
    throw new DocumentFormatError(sourcePath, `invalid frontmatter (${problems})`);
  }

  const body = text.slice(match[0].length).trim();
  if (!body)
    throw new DocumentFormatError(sourcePath, 'document has no content after the frontmatter');
  return {
    title: result.data.title.replace(/\s+/g, ' '),
    aclRoles: [...new Set(result.data.acl_roles)],
    body,
  };
}
