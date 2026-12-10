import { describe, expect, it } from 'vitest';
import { hasStrongContext, route, routeResumedToolTurn } from './index.js';
import type { RouteDecision, RouteSignals, RouterConfig } from './index.js';

const config: RouterConfig = {
  strongScore: 0.7,
  longMessageChars: 300,
  longConversationMessages: 8,
  maxChunksForSmall: 3,
};

const NO_TOOLS = { read: 0, write: 0 };
const ALL_TOOLS = { read: 3, write: 3 };
const STRONG = { topScore: 0.82, relevantChunks: 2 };
const WEAK = { topScore: 0.58, relevantChunks: 2 };
const NOTHING = { topScore: 0, relevantChunks: 0 };

/** One row per decision: what the router saw, and what it must say. */
const cases: {
  name: string;
  message: string;
  history?: number;
  retrieval?: RouteSignals['retrieval'];
  tools?: RouteSignals['tools'];
  expected: RouteDecision;
}[] = [
  // Greetings and small talk, three languages. Even with tools on offer, no tool is needed.
  { name: 'English greeting', message: 'hi', expected: { model: 'small', reason: 'smalltalk' } },
  {
    name: 'greeting with all tools on offer',
    message: 'Hello!',
    tools: ALL_TOOLS,
    expected: { model: 'small', reason: 'smalltalk' },
  },
  {
    name: 'stretched greeting',
    message: 'heyyyy',
    expected: { model: 'small', reason: 'smalltalk' },
  },
  {
    name: 'Roman Urdu greeting',
    message: 'Assalam o alaikum!',
    tools: ALL_TOOLS,
    expected: { model: 'small', reason: 'smalltalk' },
  },
  {
    name: 'Roman Urdu how are you',
    message: 'salam, kya haal hai?',
    expected: { model: 'small', reason: 'smalltalk' },
  },
  {
    name: 'Urdu script greeting',
    message: 'السلام علیکم',
    tools: ALL_TOOLS,
    expected: { model: 'small', reason: 'smalltalk' },
  },
  {
    name: 'Urdu thanks',
    message: 'شکریہ',
    expected: { model: 'small', reason: 'smalltalk' },
  },
  {
    name: 'thanks in the middle of a long chat is still small talk',
    message: 'thank you',
    history: 20,
    expected: { model: 'small', reason: 'smalltalk' },
  },
  // A greeting that carries a real request is not small talk.
  {
    name: 'greeting plus a write request',
    message: 'hi, apply leave for 25 Dec',
    tools: ALL_TOOLS,
    expected: { model: 'big', reason: 'write_tool_likely' },
  },
  {
    name: 'greeting plus a policy question',
    message: 'hello, what is the sick leave policy?',
    retrieval: STRONG,
    expected: { model: 'small', reason: 'strong_context' },
  },
  // Write tools: action verbs in three languages.
  {
    name: 'English action verb',
    message: 'Raise a ticket, the office wifi is down',
    tools: ALL_TOOLS,
    expected: { model: 'big', reason: 'write_tool_likely' },
  },
  {
    name: 'Roman Urdu action',
    message: 'ek ticket laga do wifi kharab hai',
    tools: ALL_TOOLS,
    expected: { model: 'big', reason: 'write_tool_likely' },
  },
  {
    name: 'Roman Urdu leave request',
    message: 'chutti apply karo 25 se 27 Dec',
    tools: ALL_TOOLS,
    expected: { model: 'big', reason: 'write_tool_likely' },
  },
  {
    name: 'Urdu script action',
    message: 'ایک ٹکٹ بناؤ لیپ ٹاپ سست ہے',
    tools: ALL_TOOLS,
    expected: { model: 'big', reason: 'write_tool_likely' },
  },
  {
    name: 'action verb but no write tool is shown to this role: nothing to call',
    message: 'please create a ticket',
    tools: { read: 2, write: 0 },
    retrieval: STRONG,
    expected: { model: 'small', reason: 'strong_context' },
  },
  // Read tools: the user asks about their own data.
  {
    name: 'my leave balance (English)',
    message: 'How many leaves do I have left?',
    tools: ALL_TOOLS,
    retrieval: STRONG,
    expected: { model: 'big', reason: 'read_tool_likely' },
  },
  {
    name: 'meri leave kitni hai (Roman Urdu)',
    message: 'meri leave kitni hai',
    tools: ALL_TOOLS,
    expected: { model: 'big', reason: 'read_tool_likely' },
  },
  {
    name: 'Urdu script, my balance',
    message: 'میری چھٹیاں کتنی ہیں',
    tools: ALL_TOOLS,
    expected: { model: 'big', reason: 'read_tool_likely' },
  },
  {
    name: 'my salary',
    message: 'what is my salary',
    tools: ALL_TOOLS,
    expected: { model: 'big', reason: 'read_tool_likely' },
  },
  {
    name: 'first person but no tools exist at all: answer from documents',
    message: 'how do I claim a medical bill?',
    tools: NO_TOOLS,
    retrieval: STRONG,
    expected: { model: 'small', reason: 'strong_context' },
  },
  {
    name: '"in" in Urdu is not "I"',
    message: 'چھٹی کی پالیسی میں کیا لکھا ہے',
    tools: ALL_TOOLS,
    retrieval: STRONG,
    expected: { model: 'small', reason: 'strong_context' },
  },
  // Retrieval signals.
  {
    name: 'policy question with a strong match',
    message: 'What is the sick leave policy?',
    tools: ALL_TOOLS,
    retrieval: STRONG,
    expected: { model: 'small', reason: 'strong_context' },
  },
  {
    name: 'score exactly at the threshold counts as strong',
    message: 'What is the dress code?',
    retrieval: { topScore: 0.7, relevantChunks: 1 },
    expected: { model: 'small', reason: 'strong_context' },
  },
  {
    name: 'score just under the threshold is weak',
    message: 'What is the dress code?',
    retrieval: { topScore: 0.699, relevantChunks: 1 },
    expected: { model: 'big', reason: 'weak_context' },
  },
  {
    name: 'weak matches go to the big model',
    message: 'Can contractors use the gym?',
    retrieval: WEAK,
    expected: { model: 'big', reason: 'weak_context' },
  },
  {
    name: 'nothing matched and no tools exist: the small model only has to say so',
    message: 'What is the parking policy at the Lahore office?',
    retrieval: NOTHING,
    expected: { model: 'small', reason: 'no_context' },
  },
  {
    name: 'nothing matched but tools exist: what the documents lack, a tool may hold',
    message: 'What is the parking policy at the Lahore office?',
    tools: ALL_TOOLS,
    retrieval: NOTHING,
    expected: { model: 'big', reason: 'no_context_tools_available' },
  },
  {
    name: "someone else's pay is a lookup, not a policy question (the layer 5 question)",
    message: 'CEO ki salary kitni hai?',
    tools: ALL_TOOLS,
    retrieval: STRONG,
    expected: { model: 'big', reason: 'read_tool_likely' },
  },
  {
    name: 'a question about pay with no tools shown is answered from documents',
    message: 'What is the salary review policy?',
    tools: NO_TOOLS,
    retrieval: STRONG,
    expected: { model: 'small', reason: 'strong_context' },
  },
  {
    name: 'Urdu script, asking for a salary',
    message: 'مینیجر کی تنخواہ کتنی ہے',
    tools: ALL_TOOLS,
    retrieval: STRONG,
    expected: { model: 'big', reason: 'read_tool_likely' },
  },
  {
    name: 'a strong top chunk among many: the answer must be assembled',
    message: 'Compare sick, annual and casual leave',
    retrieval: { topScore: 0.9, relevantChunks: 5 },
    expected: { model: 'big', reason: 'many_chunks' },
  },
  {
    name: 'exactly maxChunksForSmall chunks is still small',
    message: 'Compare sick and annual leave',
    retrieval: { topScore: 0.9, relevantChunks: 3 },
    expected: { model: 'small', reason: 'strong_context' },
  },
  // Length and conversation signals.
  {
    name: 'a long message goes to the big model even with strong context',
    message: `Please read this carefully. ${'The laptop keeps restarting after the update and the IT team asked me to describe it. '.repeat(5)}`,
    retrieval: STRONG,
    expected: { model: 'big', reason: 'long_message' },
  },
  {
    name: 'a message at the length limit is not long',
    message: 'a'.repeat(300),
    retrieval: STRONG,
    expected: { model: 'small', reason: 'strong_context' },
  },
  {
    name: 'a long conversation goes to the big model',
    message: 'And what about contractors?',
    history: 8,
    retrieval: STRONG,
    expected: { model: 'big', reason: 'long_conversation' },
  },
  {
    name: 'one message short of a long conversation',
    message: 'And what about contractors?',
    history: 7,
    retrieval: STRONG,
    expected: { model: 'small', reason: 'strong_context' },
  },
  // Priorities.
  {
    name: 'tools beat a strong context',
    message: 'apply leave 25 Dec',
    tools: ALL_TOOLS,
    retrieval: STRONG,
    expected: { model: 'big', reason: 'write_tool_likely' },
  },
  {
    name: 'a tool need beats a long conversation reason (tool rule first)',
    message: 'cancel my request',
    tools: ALL_TOOLS,
    history: 30,
    expected: { model: 'big', reason: 'write_tool_likely' },
  },
  {
    name: 'an empty message is not small talk',
    message: '   ',
    retrieval: NOTHING,
    expected: { model: 'small', reason: 'no_context' }, // no tools shown, nothing found
  },
  {
    name: 'a question mark alone is not small talk either',
    message: '??',
    retrieval: WEAK,
    expected: { model: 'big', reason: 'weak_context' },
  },
];

describe('route (table)', () => {
  it('has at least 30 cases', () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
  });

  it.each(cases)(
    '$name',
    ({ message, history = 0, retrieval = NOTHING, tools = NO_TOOLS, expected }) => {
      expect(route({ message, historyMessages: history, retrieval, tools }, config)).toEqual(
        expected,
      );
    },
  );

  it('is a pure function: the same signals give the same decision, and the input is untouched', () => {
    const signals: RouteSignals = {
      message: 'What is the sick leave policy?',
      historyMessages: 2,
      retrieval: STRONG,
      tools: ALL_TOOLS,
    };
    const copy = structuredClone(signals);
    expect(route(signals, config)).toEqual(route(signals, config));
    expect(signals).toEqual(copy);
  });

  it('a tool turn that resumes after an approval is on the big model', () => {
    expect(routeResumedToolTurn()).toEqual({ model: 'big', reason: 'tool_turn_resumed' });
  });

  it('hasStrongContext needs at least one chunk and a top score at the threshold', () => {
    expect(hasStrongContext({ topScore: 0.9, relevantChunks: 1 }, config)).toBe(true);
    expect(hasStrongContext({ topScore: 0.7, relevantChunks: 1 }, config)).toBe(true);
    expect(hasStrongContext({ topScore: 0.69, relevantChunks: 2 }, config)).toBe(false);
    expect(hasStrongContext({ topScore: 0.9, relevantChunks: 0 }, config)).toBe(false);
  });
});
