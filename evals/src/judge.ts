import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * LLM-as-judge: a second model reads the answer and the documents it cited and says whether the answer is
 * supported by them. It is advisory. Its known biases are in docs/LAYER-8.md: it prefers longer and more
 * fluent answers, it tends to agree with the answer it is shown, it is not deterministic across models,
 * and a small judge is a weak judge. Nothing gates on it.
 */
const RUBRIC = `You check an assistant's answer against company documents.
Say supported=true only if EVERY factual claim in the answer (numbers, names, dates, rules) is stated in the documents below.
Say supported=false if the answer states something the documents do not say, contradicts them, or cites nothing it uses.
A plain "I don't know" is supported when the documents really do not contain the answer.
Reply with JSON only: {"supported": true or false, "reason": "one short sentence"}.`;

const VerdictSchema = z.object({ supported: z.boolean(), reason: z.string() });
export type Verdict = z.infer<typeof VerdictSchema>;

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export interface JudgeOptions {
  /** Where Ollama listens. Must be this machine: the answers and documents never leave it. */
  ollamaUrl: string;
  model: string;
  timeoutMs?: number;
}

/** Throws unless the URL points at this machine. */
export function assertLocal(ollamaUrl: string): void {
  const host = new URL(ollamaUrl).hostname;
  if (!LOOPBACK.has(host)) {
    throw new Error(
      `the judge only talks to a local Ollama (got ${host}): the answers it reads can contain what users asked`,
    );
  }
}

export async function judge(
  o: JudgeOptions,
  input: { question: string; answer: string; sources: { title: string; text: string }[] },
): Promise<Verdict> {
  assertLocal(o.ollamaUrl);
  const documents = input.sources
    .map((s) => `### ${s.title}\n${s.text.slice(0, 6000)}`)
    .join('\n\n');
  const res = await fetch(`${o.ollamaUrl.replace(/\/$/, '')}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: o.model,
      stream: false,
      format: 'json',
      // Set explicitly (a lesson from layer 1): the default context would silently cut the documents.
      options: { num_ctx: 8192, num_predict: 200, temperature: 0 },
      messages: [
        { role: 'system', content: RUBRIC },
        {
          role: 'user',
          content: `Documents:\n${documents || '(none cited)'}\n\nQuestion: ${input.question}\n\nAnswer: ${input.answer}`,
        },
      ],
    }),
    signal: AbortSignal.timeout(o.timeoutMs ?? 120_000),
  });
  if (!res.ok) throw new Error(`the judge model answered HTTP ${res.status}`);
  const body = (await res.json()) as { message?: { content?: string } };
  let verdict: unknown;
  try {
    verdict = JSON.parse(body.message?.content ?? '');
  } catch {
    throw new Error('the judge did not answer with JSON');
  }
  const parsed = VerdictSchema.safeParse(verdict);
  if (!parsed.success) throw new Error('the judge answered JSON that is not a verdict');
  return parsed.data;
}

/** The full text of each company document by its `title:` front matter, so cited titles can be looked up. */
export async function loadDocuments(dir: string): Promise<Map<string, string>> {
  const docs = new Map<string, string>();
  for (const name of (await readdir(dir)).filter((f) => f.endsWith('.md'))) {
    const text = await readFile(join(dir, name), 'utf8');
    const title = /^title:\s*(.+)$/m.exec(text)?.[1]?.trim();
    if (title) docs.set(title, text);
  }
  return docs;
}
