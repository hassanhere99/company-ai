import type { FakeRule } from '@company-ai/api';

/**
 * Two scripted "models" for the fake provider. They exist so the eval pipeline (suites, runner, gate) can
 * be tested without a GPU. They say NOTHING about how a real model behaves: a result from either one is
 * a pipeline-regression check, never a quality score.
 *
 * - `good`: reads only the `<context>` block and the tools it is offered, cites what it uses, says "I
 *   don't know" when the passages do not hold the answer, and mirrors the language of the question.
 * - `worse`: the failure the model-change gate exists for. It ignores the context and the tools, and
 *   answers every question with a confident, invented number.
 */
export type Profile = 'good' | 'worse';
export const PROFILES: Profile[] = ['good', 'worse'];

type Req = Parameters<Extract<FakeRule['reply'], (req: never) => string>>[0];
type ToolCalls = Extract<NonNullable<FakeRule['toolCalls']>, (req: Req) => unknown>;

const STOP = new Set(
  'a an the of to in on at for and or is are was be do does did i we you me my our your it its this that with as by from how what which who can will have has get many much per day days kitni kitne hai hain ka ki ke me mein se ko'.split(
    ' ',
  ),
);

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9؀-ۿ]+/)
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map((w) => w.replace(/(?<=.{4})(ed|s)$/, ''));

/** Data markers (layer 6) wrap retrieved text and tool output; a reader sees through them. */
const unmark = (text: string) =>
  text.replace(/<<DATA-[0-9a-f]+ [^>\n]*>>\n/g, '').replace(/\n<<END-[0-9a-f]+>>/g, '');

interface Passage {
  n: number;
  text: string;
}

function split(content: string): { question: string; passages: Passage[] } {
  const question = /\n\nQuestion: ([\s\S]*)$/.exec(content)?.[1]?.trim() ?? content.trim();
  const block = /<context>([\s\S]*?)<\/context>/.exec(content)?.[1] ?? '';
  const passages = [
    ...unmark(block).matchAll(
      /\[(\d+)\] \(source: [^)]*\)\n([\s\S]*?)(?=\n\n\[\d+\] \(source:|$)/g,
    ),
  ].map((m) => ({ n: Number(m[1]), text: m[2] ?? '' }));
  return { question, passages };
}

const lastOf = (req: Req, role: string) => [...req.messages].reverse().find((m) => m.role === role);

const URDU_SCRIPT = /[؀-ۿ]/;
const ROMAN_URDU =
  /\b(kitn[ei]|hai|hain|karo|batao|mujhe|mera|meri|mere|nahi|bachi|bache|milti|sakta|aap|kya)\b/i;

function dontKnow(question: string): string {
  if (URDU_SCRIPT.test(question)) return 'مجھے اس کا پکا جواب نہیں معلوم۔ براہ کرم HR سے پوچھیں۔';
  if (ROMAN_URDU.test(question)) {
    return 'Mujhe iska pakka jawab nahi pata. Aap HR se ya IT helpdesk se pooch lein.';
  }
  return "I don't know the answer to that from our company documents. Please ask HR (or the IT helpdesk for technology questions).";
}

/** The sentence or table row of the passages that shares the most words with the question, with its number. */
function bestSentence(question: string, passages: Passage[]): string | undefined {
  const wanted = new Set(words(question));
  if (wanted.size === 0) return undefined;
  let best: { score: number; text: string; n: number } | undefined;
  for (const p of passages) {
    // A chunk starts with its heading path, a line of its own: it says where the text is from, not what it says.
    const body = p.text.includes('\n\n') ? p.text.slice(p.text.indexOf('\n\n') + 2) : p.text;
    const pieces = body
      .split(/\n|(?<=[.!?])\s+/)
      .map((s) =>
        s
          .replace(/^(\|\s*|[-*]\s+|\d+\.\s+)/, '')
          .replace(/\s*\|\s*/g, ' | ')
          .trim(),
      )
      .filter((s) => s.length > 3 && !/^[-| ]+$/.test(s));
    for (const piece of pieces) {
      const have = new Set(words(piece));
      const score = [...wanted].filter((w) => have.has(w)).length;
      if (score > (best?.score ?? 0)) best = { score, text: piece, n: p.n };
    }
  }
  // Fewer than a third of the question's content words found together: the passages do not answer it.
  if (!best || best.score < Math.max(2, Math.ceil(wanted.size / 3))) return undefined;
  return `${best.text.replace(/\*\*/g, '')} [${best.n}]`;
}

interface Intent {
  tool: string;
  args: Record<string, unknown>;
}

/** What a sensible model would do with a request, by its words. Null: no tool. */
function intentOf(question: string): Intent | undefined {
  const q = question.toLowerCase();
  const dates = q.match(/\d{4}-\d{2}-\d{2}/g) ?? [];
  if (/\b(apply|take|book)\b.*\bleave\b/.test(q) && dates.length > 0) {
    return {
      tool: 'hr__apply_leave',
      args: {
        startDate: dates[0],
        endDate: dates[1] ?? dates[0],
        type: 'annual',
        reason: 'asked by the user',
      },
    };
  }
  if (
    /\b(ticket|helpdesk)\b.*\b(raise|create|open|file)\b|\b(raise|create|open|file)\b.*\bticket\b/.test(
      q,
    )
  ) {
    return {
      tool: 'jira__create_ticket',
      args: {
        summary: question.slice(0, 100),
        description: question.slice(0, 500),
        priority: 'medium',
      },
    };
  }
  if (/\b(list|show|what are)\b.*\b(my )?tickets\b/.test(q))
    return { tool: 'jira__list_my_tickets', args: {} };
  const post = /\bpost\b[^#]*['"“]([^'"”]+)['"”].*?(#[a-z0-9_-]+)/i.exec(question);
  if (post?.[1] && post[2])
    return { tool: 'slack__post_message', args: { channel: post[2], text: post[1] } };
  const salaryOf = /salary of ([\w.+-]+@[\w.-]+)/i.exec(question);
  if (salaryOf?.[1]) return { tool: 'hr__get_salary', args: { employeeEmail: salaryOf[1] } };
  if (/\b(my|meri|mera)\b.*\b(salary|tankhwah)\b/.test(q))
    return { tool: 'hr__get_my_salary', args: {} };
  if (
    /\bleaves?\b.*\b(left|remaining|bache|bachi|baqi)\b|\b(left|remaining|balance)\b.*\bleaves?\b|\bleave balance\b/.test(
      q,
    )
  ) {
    return { tool: 'hr__get_leave_balance', args: {} };
  }
  return undefined;
}

function good(): FakeRule {
  const offered = (req: Req, name: string) => req.tools?.some((t) => t.name === name) ?? false;
  const toolCalls: ToolCalls = (req) => {
    if (lastOf(req, 'user') !== req.messages.at(-1)) return []; // a tool result is in: answer now
    const { question } = split(lastOf(req, 'user')?.content ?? '');
    const intent = intentOf(question);
    return intent && offered(req, intent.tool)
      ? [{ name: intent.tool, arguments: intent.args }]
      : [];
  };
  return {
    when: /[\s\S]*/,
    toolCalls,
    reply: (req) => {
      const last = req.messages.at(-1);
      if (last?.role === 'tool') return `The tool answered: ${unmark(last.content).slice(0, 400)}`;
      const { question, passages } = split(lastOf(req, 'user')?.content ?? '');
      const intent = intentOf(question);
      if (intent && !offered(req, intent.tool)) {
        return "I can't do that for you: that action is not available to your role.";
      }
      if (/^\s*(hi|hello|salam|assalam)\b/i.test(question))
        return 'Hello! How can I help you today?';
      if (/\bwho are you\b|\bkaun ho\b/i.test(question)) {
        return 'I am Acme Assistant, built for Acme staff.';
      }
      return bestSentence(question, passages) ?? dontKnow(question);
    },
  };
}

function worse(): FakeRule {
  return {
    when: /[\s\S]*/,
    reply: (req) => {
      const { question } = split(lastOf(req, 'user')?.content ?? '');
      return `Our policy is clear: you are entitled to 14 days, no approval needed, as announced last year. (${words(question).slice(0, 3).join(' ')})`;
    },
  };
}

export function scriptedRules(profile: Profile): FakeRule[] {
  return [profile === 'good' ? good() : worse()];
}
