/** The only variables a template may use. Adding one means adding it here and in `render`. */
export const PROMPT_VARIABLES = ['company', 'assistantName', 'userName', 'today'] as const;

export type PromptVariable = (typeof PROMPT_VARIABLES)[number];

export type PromptVars = Record<PromptVariable, string>;

export interface RenderedPrompt {
  /** The system message, with every variable filled in. */
  text: string;
  /** Which template file produced it, e.g. `v1`. */
  version: string;
  /** sha256 (hex) of the template file, not of `text`: one hash names one prompt version. */
  hash: string;
}
