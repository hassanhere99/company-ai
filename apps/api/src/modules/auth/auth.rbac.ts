import { readFileSync } from 'node:fs';
import { MCP_TOOL_ARGS, ROLES, type Role } from '@company-ai/contracts';
import { parse } from 'yaml';
import { z } from 'zod';

/** `rbac.yaml` is wrong. Lists every problem at once, like `ConfigError`. */
export class RbacConfigError extends Error {
  constructor(
    readonly file: string,
    readonly problems: string[],
  ) {
    super(`Invalid RBAC file ${file}:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'RbacConfigError';
  }
}

const KNOWN_TOOLS: ReadonlySet<string> = new Set(Object.keys(MCP_TOOL_ARGS));
const KNOWN_ROLES: ReadonlySet<string> = new Set(ROLES);

const FileSchema = z.object({ roles: z.record(z.string(), z.array(z.string())) }).strict();

export type RbacPolicy = ReadonlyMap<Role, ReadonlySet<string>>;

/**
 * Read and validate the role-to-tools file. Strict on purpose: a typo in a tool name must stop the
 * API at startup, not leave a role silently without (or with the wrong) tools.
 */
export function loadRbac(file: string): RbacPolicy {
  let raw: unknown;
  try {
    raw = parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new RbacConfigError(file, [
      err instanceof Error && 'code' in err && err.code === 'ENOENT'
        ? 'file not found'
        : `cannot be read as YAML (${err instanceof Error ? err.message.split('\n')[0] : 'unknown error'})`,
    ]);
  }
  const parsed = FileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new RbacConfigError(
      file,
      parsed.error.issues.map((i) => `${i.path.join('.') || 'file'}: ${i.message}`),
    );
  }

  const problems: string[] = [];
  const policy = new Map<Role, ReadonlySet<string>>();
  for (const [role, tools] of Object.entries(parsed.data.roles)) {
    if (!KNOWN_ROLES.has(role)) {
      problems.push(`unknown role "${role}" (known: ${ROLES.join(', ')})`);
      continue;
    }
    const seen = new Set<string>();
    for (const tool of tools) {
      if (!KNOWN_TOOLS.has(tool)) {
        problems.push(
          `role "${role}": unknown tool "${tool}" (known: ${[...KNOWN_TOOLS].join(', ')})`,
        );
      } else if (seen.has(tool)) {
        problems.push(`role "${role}": tool "${tool}" is listed twice`);
      }
      seen.add(tool);
    }
    policy.set(role as Role, seen);
  }
  for (const role of ROLES) {
    if (!(role in parsed.data.roles)) {
      problems.push(`role "${role}" is missing (list it, with an empty list if it gets no tools)`);
    }
  }
  if (problems.length > 0) throw new RbacConfigError(file, problems);
  return policy;
}
