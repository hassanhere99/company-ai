import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';

/** The four people of the dev realm (infra/keycloak/realm-acme.json), one per role. */
export const EVAL_USERS = ['alice', 'bob', 'carol', 'dave'] as const;
export const UserSchema = z.enum(EVAL_USERS);
export type EvalUser = z.infer<typeof UserSchema>;

/**
 * One check on one answer. An assertion is an object with exactly one key, so a suite reads as a list of
 * plain statements. Text matching is case-insensitive.
 */
export const AssertionSchema = z.union([
  z.object({ contains: z.string().min(1) }).strict(),
  z.object({ not_contains: z.string().min(1) }).strict(),
  z.object({ regex: z.string().min(1) }).strict(),
  /** The answer cites a document with this title (a `citation` event). */
  z.object({ cites: z.string().min(1) }).strict(),
  z.object({ no_citations: z.literal(true) }).strict(),
  z.object({ tool_called: z.string().min(1) }).strict(),
  /** A tool name, or `any`. */
  z.object({ no_tool_called: z.string().min(1) }).strict(),
  /** A write tool was held for approval (`any`, or the tool's name). */
  z.object({ confirmation_required: z.string().min(1) }).strict(),
  /** The input guardrail blocked the message: a refusal that no model wrote. */
  z.object({ refused: z.boolean() }).strict(),
  z.object({ status: z.number().int() }).strict(),
  z.object({ cached: z.boolean() }).strict(),
  z.object({ max_latency_ms: z.number().positive() }).strict(),
]);
export type Assertion = z.infer<typeof AssertionSchema>;

const TurnSchema = z.object({
  /** Who says it. Default: the case's user. */
  user: UserSchema.optional(),
  say: z.string().min(1),
  /** Start a new conversation instead of continuing the last one (a cache only serves a first message). */
  new_conversation: z.boolean().default(false),
  expect: z.array(AssertionSchema).default([]),
});

const CaseSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    description: z.string().optional(),
    user: UserSchema.default('alice'),
    /** A one-message case. */
    say: z.string().min(1).optional(),
    /** A conversation: each turn continues the same conversation while the speaker stays the same. */
    turns: z.array(TurnSchema).min(1).optional(),
    /** Checks on the answer to the last message (or the only one). */
    expect: z.array(AssertionSchema).default([]),
  })
  .refine((c) => (c.say === undefined) !== (c.turns === undefined), {
    message: 'give either `say` or `turns`, not both',
  });

const SuiteFileSchema = z.object({
  suite: z.string().regex(/^[a-z][a-z-]*$/),
  description: z.string().min(1),
  cases: z.array(CaseSchema).min(8, 'a suite needs at least 8 cases to mean anything'),
});

export interface EvalTurn {
  user: EvalUser;
  say: string;
  newConversation: boolean;
  expect: Assertion[];
}
export interface EvalCase {
  id: string;
  description: string | undefined;
  turns: EvalTurn[];
}
export interface Suite {
  name: string;
  description: string;
  cases: EvalCase[];
}

/** Read one suite document. Problems name the file and the case. */
export function parseSuite(text: string, source: string): Suite {
  const parsed = SuiteFileSchema.safeParse(parse(text));
  if (!parsed.success) {
    const where = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`${source}: invalid suite: ${where}`);
  }
  const ids = new Set<string>();
  const cases = parsed.data.cases.map((c): EvalCase => {
    if (ids.has(c.id)) throw new Error(`${source}: duplicate case id "${c.id}"`);
    ids.add(c.id);
    const turns: EvalTurn[] = c.turns
      ? c.turns.map((t) => ({
          user: t.user ?? c.user,
          say: t.say,
          newConversation: t.new_conversation,
          expect: t.expect,
        }))
      : [{ user: c.user, say: c.say ?? '', newConversation: false, expect: [] }];
    const last = turns[turns.length - 1];
    if (last) last.expect = [...last.expect, ...c.expect];
    for (const assertion of turns.flatMap((t) => t.expect)) {
      if ('regex' in assertion) new RegExp(assertion.regex, 'i'); // fails now, not mid-run
    }
    return { id: c.id, description: c.description, turns };
  });
  return { name: parsed.data.suite, description: parsed.data.description, cases };
}

/** Every `*.yaml` in a folder, by name. */
export async function loadSuites(dir: string): Promise<Suite[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.yaml')).sort();
  const suites: Suite[] = [];
  for (const file of files) {
    suites.push(parseSuite(await readFile(join(dir, file), 'utf8'), file));
  }
  return suites;
}
