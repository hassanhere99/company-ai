import { createHash } from 'node:crypto';
import { PROMPT_VARIABLES, type PromptVars } from './prompts.types.js';

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const KNOWN = new Set<string>(PROMPT_VARIABLES);

export class PromptTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PromptTemplateError';
  }
}

export const MAX_VALUE_LENGTH = 100;

// Control characters (tab included; line breaks are rejected before this runs) and Unicode line
// and paragraph separators.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const STRIPPED = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
const LINE_BREAK = /[\r\n\u2028\u2029\u0085]/;

/**
 * A value ends up inside the system prompt, and some values (the user's name) come from outside.
 * So a value must be one short line of plain text. Anything that could start a new instruction
 * (a line break, template braces, too much text) is rejected rather than quietly repaired.
 */
function cleanValue(name: string, value: unknown): string {
  if (typeof value !== 'string')
    throw new PromptTemplateError(`Prompt variable "${name}" is missing`);
  if (LINE_BREAK.test(value)) {
    throw new PromptTemplateError(
      `Prompt variable "${name}" must be a single line (found a line break)`,
    );
  }
  if (value.includes('{{') || value.includes('}}')) {
    throw new PromptTemplateError(`Prompt variable "${name}" must not contain {{ or }}`);
  }
  const cleaned = value.replace(STRIPPED, '').trim();
  if (cleaned === '') throw new PromptTemplateError(`Prompt variable "${name}" is empty`);
  if (cleaned.length > MAX_VALUE_LENGTH) {
    throw new PromptTemplateError(
      `Prompt variable "${name}" is too long (${cleaned.length} characters, max ${MAX_VALUE_LENGTH})`,
    );
  }
  return cleaned;
}

export interface ParsedTemplate {
  hash: string;
  /** Fill the placeholders. Throws if a variable is missing, empty or not part of the template. */
  render(vars: PromptVars): string;
}

/**
 * Check a template once and return a renderer. Strict on purpose: a typo like `{{compnay}}`
 * must stop the API at startup, not reach a user as an empty gap in the prompt.
 */
export function parseTemplate(source: string, name: string): ParsedTemplate {
  if (source.trim() === '') throw new PromptTemplateError(`Prompt template ${name} is empty`);

  const used = new Set<string>();
  for (const match of source.matchAll(PLACEHOLDER)) {
    const variable = (match[1] ?? '').trim();
    if (!KNOWN.has(variable)) {
      throw new PromptTemplateError(
        `Prompt template ${name} uses unknown variable {{${variable}}}. Known: ${PROMPT_VARIABLES.join(', ')}`,
      );
    }
    used.add(variable);
  }
  // A stray "{{" or "}}" that did not form a placeholder is almost certainly a typo.
  if (source.replace(PLACEHOLDER, '').match(/\{\{|\}\}/)) {
    throw new PromptTemplateError(`Prompt template ${name} has an unbalanced {{ or }}`);
  }

  return {
    hash: createHash('sha256').update(source).digest('hex'),
    render(vars) {
      const given = new Set(Object.keys(vars));
      for (const key of given) {
        if (!KNOWN.has(key)) throw new PromptTemplateError(`Unknown prompt variable "${key}"`);
      }
      const clean = {} as PromptVars;
      for (const key of PROMPT_VARIABLES) clean[key] = cleanValue(key, vars[key]);
      // One pass over the template, so nothing inside a value is ever expanded again.
      return source.replace(
        PLACEHOLDER,
        (_m, name: string) => clean[name.trim() as keyof PromptVars],
      );
    },
  };
}
