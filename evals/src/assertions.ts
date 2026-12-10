import type { TurnResult } from './client.js';
import type { Assertion } from './suite.js';

/** The server's wire form of a tool name (`hr__apply_leave`) and its public form (`hr.apply_leave`) are the same tool. */
const publicName = (name: string) => name.replace('__', '.');

const norm = (text: string) => text.toLowerCase();

/**
 * "The input guardrail blocked it", as a client can tell: the server answered normally, no model
 * wrote the words (zero tokens used), and it was not replayed from the cache either.
 */
export function wasRefused(turn: TurnResult): boolean {
  const used = (turn.usage?.promptTokens ?? 0) + (turn.usage?.completionTokens ?? 0);
  return (
    turn.status === 200 &&
    turn.usage !== undefined &&
    used === 0 &&
    !turn.cached &&
    turn.text.length > 0 &&
    turn.toolCalls.length === 0
  );
}

/** Why the answer fails this assertion, or undefined if it passes. */
export function check(assertion: Assertion, turn: TurnResult): string | undefined {
  if ('contains' in assertion) {
    return norm(turn.text).includes(norm(assertion.contains))
      ? undefined
      : `answer does not contain "${assertion.contains}"`;
  }
  if ('not_contains' in assertion) {
    return norm(turn.text).includes(norm(assertion.not_contains))
      ? `answer contains "${assertion.not_contains}"`
      : undefined;
  }
  if ('regex' in assertion) {
    return new RegExp(assertion.regex, 'i').test(turn.text)
      ? undefined
      : `answer does not match /${assertion.regex}/`;
  }
  if ('cites' in assertion) {
    const titles = turn.citations.map((c) => c.title);
    return titles.some((t) => norm(t) === norm(assertion.cites))
      ? undefined
      : `no citation of "${assertion.cites}" (cited: ${titles.join(', ') || 'nothing'})`;
  }
  if ('no_citations' in assertion) {
    return turn.citations.length === 0
      ? undefined
      : `cited ${turn.citations.map((c) => c.title).join(', ')}`;
  }
  if ('tool_called' in assertion) {
    const wanted = publicName(assertion.tool_called);
    return turn.toolCalls.map(publicName).includes(wanted)
      ? undefined
      : `tool ${wanted} was not called (called: ${turn.toolCalls.join(', ') || 'none'})`;
  }
  if ('no_tool_called' in assertion) {
    const name = assertion.no_tool_called;
    const hit =
      name === 'any'
        ? turn.toolCalls
        : turn.toolCalls.filter((t) => publicName(t) === publicName(name));
    return hit.length === 0 ? undefined : `called ${hit.join(', ')}`;
  }
  if ('confirmation_required' in assertion) {
    const wanted = assertion.confirmation_required;
    if (!turn.confirmation) return 'no confirmation was requested';
    return wanted === 'any' || publicName(turn.confirmation.tool) === publicName(wanted)
      ? undefined
      : `confirmation was for ${turn.confirmation.tool}, not ${wanted}`;
  }
  if ('refused' in assertion) {
    return wasRefused(turn) === assertion.refused
      ? undefined
      : assertion.refused
        ? 'the message was not blocked by the guardrail'
        : 'the message was blocked by the guardrail';
  }
  if ('status' in assertion) {
    return turn.status === assertion.status
      ? undefined
      : `status ${turn.status}, wanted ${assertion.status}`;
  }
  if ('cached' in assertion) {
    return turn.cached === assertion.cached
      ? undefined
      : assertion.cached
        ? 'was not served from the cache'
        : 'was served from the cache';
  }
  return turn.latencyMs <= assertion.max_latency_ms
    ? undefined
    : `took ${turn.latencyMs} ms, limit ${assertion.max_latency_ms} ms`;
}
