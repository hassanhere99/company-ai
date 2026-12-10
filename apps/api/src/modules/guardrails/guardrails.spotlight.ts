import { randomBytes } from 'node:crypto';

/** A fresh boundary for one request. The content being wrapped cannot know it, so it cannot close the block. */
export function newBoundary(): string {
  return randomBytes(12).toString('hex');
}

export type DataKind = 'document' | 'tool_output';

/** The `source` is shown in the opening marker; keep it to one harmless line. */
function label(source: string): string {
  return source.replace(/[^\w.\-/ ]/g, '_').slice(0, 80);
}

/**
 * Wrap untrusted text (a retrieved chunk, a tool's output) in markers that carry a per-request random
 * token. The system prompt tells the model that everything between the markers is data. This is
 * "spotlighting": it does not stop a model from being fooled, it gives the model a reliable way to see
 * where untrusted text starts and ends. A copy of the boundary inside the content is removed, though
 * nothing can predict it.
 */
export function spotlight(
  boundary: string,
  kind: DataKind,
  source: string,
  content: string,
): string {
  const clean = content.split(boundary).join('');
  return `<<DATA-${boundary} kind="${kind}" source="${label(source)}">>\n${clean}\n<<END-${boundary}>>`;
}
