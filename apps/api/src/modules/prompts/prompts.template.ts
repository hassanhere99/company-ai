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
      for (const key of PROMPT_VARIABLES) {
        const value = vars[key] as string | undefined; // callers outside TS may omit it
        if (typeof value !== 'string' || value.trim() === '') {
          throw new PromptTemplateError(`Prompt variable "${key}" is missing or empty`);
        }
      }
      // One pass: values are inserted as-is, so a value containing "{{x}}" is not re-expanded.
      return source.replace(
        PLACEHOLDER,
        (_m, name: string) => vars[name.trim() as keyof PromptVars],
      );
    },
  };
}
