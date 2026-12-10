import type { ChatChunk, ChatRequest, LLMProvider, Msg } from './llm.types.js';

/**
 * Tool names on the wire. Providers that speak the OpenAI-style tool format (Ollama's models are
 * trained on it, most hosted APIs enforce it) only accept function names of letters, digits, `_`
 * and `-`, at most 64 characters. Our registry names read `hr.apply_leave` (good in logs and audit
 * trails), so every provider translates at its boundary: `hr.apply_leave` <-> `hr__apply_leave`.
 * This file is the ONE place that knows the rule.
 */
export const WIRE_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

export const toWireToolName = (name: string): string => name.replace('.', '__');
export const fromWireToolName = (wire: string): string => wire.replace('__', '.');

/**
 * Why a registry name cannot be sent to a model, or undefined if it can. A name is fine only if it
 * is a valid wire name AND maps back to itself, so two different tools can never share a wire name.
 */
export function wireNameProblem(name: string): string | undefined {
  const wire = toWireToolName(name);
  const [server, tool] = name.split('.');
  if (!server || !tool || !WIRE_TOOL_NAME.test(wire)) {
    return `"${wire}" is not a valid tool name for models (letters, digits, "_" and "-", 1-64 characters)`;
  }
  if (fromWireToolName(wire) !== name) {
    return `"${name}" would be ambiguous on the wire ("${wire}" maps back to a different name; server names must not contain "__" or end with "_")`;
  }
  return undefined;
}

const toWireMsg = (m: Msg): Msg => ({
  ...m,
  ...(m.toolCalls
    ? { toolCalls: m.toolCalls.map((c) => ({ ...c, name: toWireToolName(c.name) })) }
    : {}),
  ...(m.toolName ? { toolName: toWireToolName(m.toolName) } : {}),
});

const toWireRequest = (req: ChatRequest): ChatRequest => ({
  ...req,
  messages: req.messages.map(toWireMsg),
  ...(req.tools ? { tools: req.tools.map((t) => ({ ...t, name: toWireToolName(t.name) })) } : {}),
});

/**
 * Wrap a provider so that it only ever sees wire names, and callers only ever see registry names:
 * requests are translated on the way in, `tool_call` chunks on the way out.
 */
export function withWireToolNames<P extends LLMProvider>(inner: P): P {
  async function* chat(req: ChatRequest): AsyncGenerator<ChatChunk> {
    for await (const chunk of inner.chat(toWireRequest(req))) {
      yield chunk.type === 'tool_call'
        ? { type: 'tool_call', call: { ...chunk.call, name: fromWireToolName(chunk.call.name) } }
        : chunk;
    }
  }
  return Object.assign({}, inner, { chat });
}
