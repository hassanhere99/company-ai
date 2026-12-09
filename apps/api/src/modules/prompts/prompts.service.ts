import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseTemplate, PromptTemplateError } from './prompts.template.js';
import type { PromptVars, RenderedPrompt } from './prompts.types.js';

export interface PromptsService {
  /** Fill the active template. Throws `PromptTemplateError` on a missing or unknown variable. */
  render(vars: PromptVars): RenderedPrompt;
  readonly version: string;
  /** sha256 of the active template file. */
  readonly hash: string;
}

export interface PromptsServiceOptions {
  /** Folder with `system.<version>.md` files. */
  dir: string;
  /** Which version is active, e.g. `v1`. */
  version: string;
}

/**
 * Loads and validates the active template once, synchronously. Call it at startup: a missing or
 * broken file throws here, so the API refuses to start instead of failing on the first chat.
 */
export function createPromptsService({ dir, version }: PromptsServiceOptions): PromptsService {
  const file = join(dir, `system.${version}.md`);
  let source: string;
  try {
    source = readFileSync(file, 'utf8');
  } catch (cause) {
    throw new PromptTemplateError(
      `Cannot read system prompt template ${file} (SYSTEM_PROMPT_VERSION=${version}): ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
  }
  const template = parseTemplate(source, file);

  return {
    version,
    hash: template.hash,
    render: (vars) => ({ text: template.render(vars), version, hash: template.hash }),
  };
}
