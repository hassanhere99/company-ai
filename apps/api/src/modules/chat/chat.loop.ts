import type { Role, SseEvent, Usage } from '@company-ai/contracts';
import { z } from 'zod';
import type { Logger } from '../../core/logger.js';
import { genai, type Span } from '../../core/telemetry.js';
import type { AuditEntry, AuditService } from '../audit/index.js';
import type { AuthService } from '../auth/index.js';
import type { ConversationsService } from '../conversations/index.js';
import {
  LLMAbortedError,
  type LLMProvider,
  type Msg,
  type ToolCall,
  type ToolDef,
} from '../llm/index.js';
import {
  looksLikeNoAnswer,
  REFUSAL_OPENING_CHARS,
  type ModelTier,
  type RouteDecision,
} from '../router/index.js';
import { redactText, type Turn, type TurnState } from '../guardrails/index.js';
import type { ToolOutcome, ToolsService } from '../tools/index.js';
import { recordGuardrail } from './chat.guardrails.js';

/** One round of tool use: the model's reply that asked for tools, and how far we got. */
const RoundSchema = z.object({
  /** Text the model wrote before (or instead of) the calls. */
  assistantText: z.string(),
  calls: z.array(
    z.object({ id: z.string(), name: z.string(), arguments: z.record(z.string(), z.unknown()) }),
  ),
  /** Results of the calls before `index`, in order. */
  results: z.array(z.object({ callId: z.string(), name: z.string(), content: z.string() })),
  /** The call being handled. When we stop for approval, this is the write call. */
  index: z.number().int().nonnegative(),
});
export type Round = z.infer<typeof RoundSchema>;

const MsgSchema = z.object({
  role: z.enum(['system', 'user', 'assistant', 'tool']),
  content: z.string(),
  toolCalls: z
    .array(
      z.object({ id: z.string(), name: z.string(), arguments: z.record(z.string(), z.unknown()) }),
    )
    .optional(),
  toolCallId: z.string().optional(),
  toolName: z.string().optional(),
});

/**
 * Everything needed to carry on after the human answers. It is stored in Redis with the pending
 * action (so it expires with it), and read back on `POST /chat/confirm`.
 */
export const ResumeStateSchema = z.object({
  /** The messages the model has seen so far (system prompt, history, the question with its context). */
  transcript: z.array(MsgSchema),
  round: RoundSchema,
  /** Model calls used so far; the loop limit counts across a pause. */
  iteration: z.number().int().nonnegative(),
  usage: z.object({ promptTokens: z.number(), completionTokens: z.number() }),
  prompt: z.object({ version: z.string(), hash: z.string() }),
  contextChunkIds: z.array(z.string()),
  /** The markers and canary of the request that proposed the action: the system prompt in `transcript` names them. */
  guard: z.object({
    boundary: z.string(),
    canary: z.string(),
    flagged: z.boolean(),
    language: z.enum(['en', 'roman-ur', 'ur']),
    allowedEmails: z.array(z.string()),
  }),
});
export type ResumeState = z.infer<typeof ResumeStateSchema>;

export interface LoopDeps {
  llm: LLMProvider;
  conversations: ConversationsService;
  /** Null when no tool server is up: the loop is then a single plain model call. */
  tools: ToolsService | undefined;
  /** `MODEL_SMALL`: answers a turn the router sent to the small tier. Never shown tools. */
  smallModel: string;
  /** `MODEL_BIG`: answers a turn on the big tier, and is the only one shown tools (1.5B models call them badly). */
  bigModel: string;
  /** The router's decision for this turn (or the resumed-tool-turn decision on a confirmation). */
  route: RouteDecision;
  /** Retrieval found a strong match, so a small model that says "I don't know" has failed: retry on big. */
  strongContext: boolean;
  /** Called once per model call (also a failed or discarded one): the usage log and the token budget. */
  onModelCall: (call: ModelCallInfo) => Promise<void>;
  maxIterations: number;
  userId: string;
  /** The access token of THIS request, exchanged per MCP server by `tools`. Never stored or logged. */
  userToken: string;
  /** The roles of THIS request's token (also on a confirmation: never remembered from before). */
  roles: Role[];
  /** Decides which tools the model is offered, and refuses a call to any other. */
  auth: Pick<AuthService, 'canUse'>;
  /** Every tool-call decision is recorded here. */
  audit: Pick<AuditService, 'record'>;
  requestId: string;
  /** The trace id of this request; stored on every row the turn writes. Undefined when tracing is off. */
  traceId?: string | undefined;
  conversationId: string;
  /** This request's data markers, canary and output guard. */
  turn: Turn;
  signal: AbortSignal;
  logger: Logger;
  /** The request's root span: model calls, tool calls and the output guard are its children. */
  span: Span;
  /** `gen_ai.provider.name` of the model spans (`ollama`, `fake`). */
  providerName?: string | undefined;
}

type Decision = Pick<AuditEntry, 'decision' | 'decidedBy' | 'reason'>;

/**
 * What an outcome means for the audit log. `fromRun` says whether the call went to the MCP server
 * (its answer is then the server's decision) or was refused before, by the API.
 */
function decisionOf(outcome: ToolOutcome, fromRun: boolean): Decision {
  if (!outcome.isError) return { decision: 'allowed', decidedBy: 'server' };
  switch (outcome.failure) {
    case 'forbidden':
      return fromRun
        ? { decision: 'denied', decidedBy: 'server', reason: 'forbidden' }
        : { decision: 'denied', decidedBy: 'api', reason: 'role_not_allowed' };
    case 'tool_error':
      return { decision: 'error', decidedBy: 'server', reason: 'tool_error' };
    default:
      return { decision: 'error', decidedBy: 'api', reason: outcome.failure ?? 'error' };
  }
}

export interface LoopStart {
  transcript: Msg[];
  iteration: number;
  usage: Usage;
  prompt: { version: string; hash: string };
  contextChunkIds: string[];
  /** Stored with a pending action, so the confirmation continues with the same markers and canary. */
  guard: TurnState;
  /** Carry on a round that stopped for a human's decision. */
  resume?: {
    round: Round;
    actionId: string;
    approved: boolean;
    approvedArgs: Record<string, unknown>;
  };
}

/** What happened in one model call. Chat turns it into an `llm_calls` row and a token-budget entry. */
export interface ModelCallInfo {
  model: string;
  tier: ModelTier;
  /** The router's reason, or `escalated_<outcome>` on the retry. */
  reason: string;
  usage: Usage;
  latencyMs: number;
  /** True on the retry on the big model after the small one failed. */
  escalated: boolean;
  outcome: 'ok' | 'refusal' | 'empty' | 'error';
}

/**
 * What the turn has done so far. `partialAnswer` is the text of the current call, so a disconnect can
 * still save it; the rest tells the caller how the turn ended (the cache decides from it).
 */
export interface Progress {
  partialAnswer: string;
  /** Tool calls the model made or proposed in this turn. */
  toolCalls: number;
  /** The canary guard cut the answer. */
  leaked: boolean;
  /** The model answered and the answer was stored: the loop ended with `done` (a leak refusal is not that). */
  completed: boolean;
  /** The model that wrote the final answer, and the router's tier it ran as. */
  model?: string;
  tier?: ModelTier;
}

export function newProgress(): Progress {
  return { partialAnswer: '', toolCalls: 0, leaked: false, completed: false };
}

interface ModelAttempt {
  calls: ToolCall[];
  usage: Usage;
  latencyMs: number;
  /** The canary guard stopped the stream. */
  leaked: boolean;
  /** Redacted text not yet sent to the client (only when the start of the answer was held back). */
  held: string[];
  /** At least one token has gone to the client: the attempt can no longer be thrown away. */
  released: boolean;
  /** The held start of the answer was a refusal, so reading the model was stopped early. */
  abandoned: boolean;
  redactions: Record<string, number>;
  /** The model failed (not: the client left). Thrown by the caller unless it retries. */
  error?: Error;
}

function outcomeOf(
  attempt: ModelAttempt,
  strongContext: boolean,
  answer: string,
): ModelCallInfo['outcome'] {
  if (attempt.error) return 'error';
  if (attempt.leaked) return 'ok'; // a security event, not a quality failure: never retried
  if (attempt.calls.length > 0) return 'ok';
  if (attempt.abandoned) return 'refusal';
  if (answer.trim() === '') return 'empty';
  return strongContext && looksLikeNoAnswer(answer) ? 'refusal' : 'ok';
}

/**
 * One model call, streamed through the output guard (canary check, then PII redaction). A model
 * failure is returned, not thrown, so the caller can retry on another model if no token has been sent
 * yet; a client that left always throws.
 *
 * With `hold` the first `hold.chars` characters of the answer are kept back, because the start of an
 * answer is where a refusal is: if `hold.isRefusal` says the start is one, reading stops (`abandoned`)
 * and nothing was sent; otherwise the held text is sent and the rest streams live.
 */
async function* callModel(
  deps: LoopDeps,
  transcript: Msg[],
  call: {
    model: string;
    offered: ToolDef[];
    hold?: { chars: number; isRefusal: (start: string) => boolean };
  },
  progress: Progress,
): AsyncGenerator<SseEvent, ModelAttempt> {
  const started = performance.now();
  const calls: ToolCall[] = [];
  const held: string[] = [];
  const usage: Usage = { promptTokens: 0, completionTokens: 0 };
  // Everything the model says passes through this: the canary check, then PII redaction. What the
  // client sees, what is stored and what goes back to the model next round is the redacted text.
  const out = deps.turn.outputGuard();
  let leaked = false;
  let released = false;
  let abandoned = false;
  let heldChars = 0;
  const result = (error?: Error): ModelAttempt => ({
    calls,
    usage,
    latencyMs: Math.round(performance.now() - started),
    leaked,
    held,
    released,
    abandoned,
    redactions: out.counts,
    ...(error ? { error } : {}),
  });

  try {
    for await (const chunk of deps.llm.chat({
      model: call.model,
      // A copy: the provider (and test fakes) may keep the array it was given.
      messages: [...transcript],
      ...(call.offered.length > 0 ? { tools: call.offered } : {}),
      signal: deps.signal,
    })) {
      if (chunk.type === 'text') {
        const piece = out.push(chunk.delta);
        if (piece.text) {
          progress.partialAnswer += piece.text;
          if (call.hold && !released) {
            held.push(piece.text);
            heldChars += piece.text.length;
            if (heldChars >= call.hold.chars) {
              if (call.hold.isRefusal(progress.partialAnswer)) {
                abandoned = true;
                break; // the model gave up: nothing has been sent, so the caller can try another
              }
              for (const text of held.splice(0)) yield { event: 'token', data: { text } };
              released = true;
            }
          } else {
            released = true;
            yield { event: 'token', data: { text: piece.text } };
          }
        }
        if (piece.leaked) {
          leaked = true;
          break; // stop reading the model: the rest of its answer is never released
        }
      } else if (chunk.type === 'tool_call') {
        calls.push(chunk.call);
      } else {
        usage.promptTokens += chunk.usage.promptTokens;
        usage.completionTokens += chunk.usage.completionTokens;
      }
    }
  } catch (err) {
    // The model failed or the client left: what was held back is released (redacted), so the
    // partial answer that gets stored is complete up to the failure.
    const tail = out.flush();
    if (tail) {
      progress.partialAnswer += tail;
      if ((released || !call.hold) && !deps.signal.aborted) {
        released = true;
        yield { event: 'token', data: { text: tail } };
      }
    }
    if (deps.signal.aborted || err instanceof LLMAbortedError) throw err;
    return result(err instanceof Error ? err : new Error(String(err)));
  }

  if (!leaked && !abandoned) {
    const tail = out.flush();
    if (tail) {
      progress.partialAnswer += tail;
      if (call.hold && !released) {
        held.push(tail);
      } else {
        released = true;
        yield { event: 'token', data: { text: tail } };
      }
    }
  }
  return result();
}

/**
 * What an assistant message records about its origin: the model that wrote it, the router's tier and
 * the trace of the request. With the prompt hash, any answer can be traced back to all three.
 */
export function whoWroteIt(
  deps: { traceId?: string | undefined },
  progress: Pick<Progress, 'model' | 'tier'>,
) {
  return {
    ...(progress.model ? { model: progress.model } : {}),
    ...(progress.tier ? { route: progress.tier } : {}),
    ...(deps.traceId ? { traceId: deps.traceId } : {}),
  };
}

/** Close the span of one model call: the GenAI usage attributes, and (opt-in, redacted) the text. */
function endModelSpan(
  span: Span,
  call: {
    attempt: ModelAttempt;
    outcome: ModelCallInfo['outcome'];
    model: string;
    transcript: Msg[];
    answer: string;
  },
): void {
  const { attempt } = call;
  span.setAttributes({
    [genai.RESPONSE_MODEL]: call.model,
    [genai.USAGE_INPUT_TOKENS]: attempt.usage.promptTokens,
    [genai.USAGE_OUTPUT_TOKENS]: attempt.usage.completionTokens,
    [genai.RESPONSE_FINISH_REASONS]: [
      attempt.error ? 'error' : attempt.calls.length > 0 ? 'tool_calls' : 'stop',
    ],
    'llm.outcome': call.outcome,
    'llm.latency_ms': attempt.latencyMs,
  });
  // Off by default. With OTEL_CAPTURE_CONTENT (never in production) the text is added, redacted and
  // cut. The system prompt is left out: it holds this process's canary.
  if (span.capturesContent) {
    span.setContent({
      [genai.INPUT_MESSAGES]: JSON.stringify(
        call.transcript
          .filter((m) => m.role !== 'system')
          .map((m) => ({ role: m.role, content: redactText(m.content).text.slice(0, 1500) })),
      ),
      [genai.OUTPUT_MESSAGES]: JSON.stringify([
        { role: 'assistant', content: redactText(call.answer).text.slice(0, 2000) },
      ]),
    });
  }
  if (attempt.error) span.fail(attempt.error);
  span.end();
}

const DECLINED =
  'The user declined this action. It was NOT carried out. Do not try it again unless they ask; ' +
  'acknowledge it briefly and ask if they want something else.';

/**
 * The tool loop. Ask the model; if it asks for tools, run them (reads at once, writes only after a
 * human approved), give the results back, and ask again, up to `maxIterations` model calls.
 *
 * Ends in exactly one way: `done` (the model answered), `error`, or `confirmation_required` (a write
 * action is waiting for a human; the stream stops there and `POST /chat/confirm` resumes it).
 * Problems with a tool (bad arguments, an error, a timeout) go back to the model as the tool's
 * result so it can correct itself; they never abort the turn.
 */
export async function* runToolLoop(
  deps: LoopDeps,
  start: LoopStart,
  progress: Progress,
): AsyncGenerator<SseEvent> {
  const { conversations, tools, userId, conversationId, signal, logger } = deps;
  const transcript = [...start.transcript];
  let iteration = start.iteration;
  const usage: Usage = { ...start.usage };
  let resume = start.resume;

  for (;;) {
    let round: Round;

    if (resume) {
      round = resume.round;
    } else {
      if (iteration >= deps.maxIterations) {
        logger.warn({ conversationId, iteration }, 'tool loop limit reached');
        yield {
          event: 'error',
          data: {
            code: 'tool_loop_limit',
            message:
              'I could not finish this within the allowed number of steps. Please try rephrasing or doing it in smaller parts.',
          },
        };
        return;
      }
      iteration++;

      // The model is shown only what the user's roles allow: least privilege, not the security
      // boundary (each MCP server decides again from the caller's own token).
      const allowed = (tools?.definitions() ?? []).filter((d) =>
        deps.auth.canUse(deps.roles, d.name),
      );
      let tier: ModelTier = deps.route.model;
      let reason: string = deps.route.reason;
      let escalated = false;
      let attempt: ModelAttempt;
      for (;;) {
        // The router's rule: whenever tools are shown the model is the big one, so a small turn is
        // shown none.
        const offered = tier === 'big' ? allowed : [];
        const model = tier === 'big' ? deps.bigModel : deps.smallModel;
        const mayEscalate = tier === 'small' && !escalated;
        progress.partialAnswer = '';
        // Set before the call: a partial answer saved after a failure still names its model.
        progress.model = model;
        progress.tier = tier;
        // One span per model call, escalation retries included. GenAI semantic conventions: the span
        // is named `<operation> <model>` and carries the model and token counts, never the text.
        const llmSpan = deps.span.child(`${genai.OPERATION_CHAT} ${model}`, {
          [genai.OPERATION_NAME]: genai.OPERATION_CHAT,
          [genai.PROVIDER_NAME]: deps.providerName,
          [genai.REQUEST_MODEL]: model,
          'llm.route': tier,
          'llm.route_reason': reason,
          'llm.escalated': escalated,
          'llm.tools_offered': offered.length,
          'llm.iteration': iteration,
        });
        try {
          attempt = yield* callModel(
            deps,
            transcript,
            {
              model,
              offered,
              // Where retrieval found strong context, "I don't know" from the small model is a failure.
              // Tokens cannot be taken back once sent, so the start of such an answer is held until it
              // is clear it is not a refusal.
              ...(mayEscalate && deps.strongContext
                ? { hold: { chars: REFUSAL_OPENING_CHARS, isRefusal: looksLikeNoAnswer } }
                : {}),
            },
            progress,
          );
        } catch (err) {
          // The client left (or something unexpected broke): the span still ends, marked failed.
          llmSpan.fail(err);
          llmSpan.end();
          throw err;
        }
        const outcome = outcomeOf(attempt, deps.strongContext, progress.partialAnswer);
        endModelSpan(llmSpan, {
          attempt,
          outcome,
          model,
          transcript,
          answer: progress.partialAnswer,
        });
        await deps.onModelCall({
          model,
          tier,
          reason,
          usage: attempt.usage,
          latencyMs: attempt.latencyMs,
          escalated,
          outcome,
        });
        usage.promptTokens += attempt.usage.promptTokens;
        usage.completionTokens += attempt.usage.completionTokens;
        if (mayEscalate && outcome !== 'ok' && !attempt.leaked && !attempt.released) {
          logger.info(
            { conversationId, outcome },
            'small model failed: retrying once on the big model',
          );
          tier = 'big';
          reason = `escalated_${outcome}`;
          escalated = true;
          continue;
        }
        if (attempt.error) throw attempt.error;
        break;
      }
      const { calls } = attempt;

      // What the small model wrote was held: release it now (the same pieces, in the same order).
      for (const piece of attempt.held) yield { event: 'token', data: { text: piece } };
      const redacted = Object.entries(attempt.redactions).filter(([, n]) => n > 0);
      deps.span
        .child('guardrails.output', {
          'guardrails.redactions': redacted.reduce((sum, [, n]) => sum + n, 0),
          'guardrails.redaction_kinds': redacted.map(([kind]) => kind),
          'guardrails.canary_leak': attempt.leaked,
        })
        .end();
      if (redacted.length > 0) {
        await recordGuardrail(deps.audit, deps, 'output', {
          decision: 'allowed',
          reason: 'pii_redacted',
          args: Object.fromEntries(redacted),
        });
      }

      if (attempt.leaked) {
        // The model started to recite the system prompt (the canary is in it). Replace the rest.
        const refusal = deps.turn.leakRefusal();
        logger.warn({ conversationId }, 'system prompt leak stopped mid-stream (canary seen)');
        await recordGuardrail(deps.audit, deps, 'output', {
          decision: 'denied',
          reason: 'system_prompt_leak',
          args: { stage: 'stream' },
        });
        progress.partialAnswer += refusal;
        progress.leaked = true;
        yield { event: 'token', data: { text: refusal } };
        const saved = await conversations.append(userId, conversationId, {
          role: 'assistant',
          content: progress.partialAnswer,
          prompt: start.prompt,
          contextChunkIds: start.contextChunkIds,
          ...whoWroteIt(deps, progress),
        });
        yield {
          event: 'done',
          data: { conversationId, messageId: saved.id, usage, cached: false },
        };
        return;
      }

      if (calls.length === 0 || !tools) {
        if (calls.length > 0)
          logger.warn({ conversationId }, 'model asked for tools that were not offered');
        const saved = await conversations.append(userId, conversationId, {
          role: 'assistant',
          content: progress.partialAnswer,
          prompt: start.prompt,
          contextChunkIds: start.contextChunkIds,
          ...whoWroteIt(deps, progress),
        });
        progress.completed = true;
        yield {
          event: 'done',
          data: { conversationId, messageId: saved.id, usage, cached: false },
        };
        return;
      }
      progress.toolCalls += calls.length;
      round = { assistantText: progress.partialAnswer, calls, results: [], index: 0 };
    }

    // ---- run the calls of this round, in order ----
    const roundResume = resume;
    resume = undefined;
    for (; round.index < round.calls.length; round.index++) {
      const call = round.calls[round.index];
      if (!call || !tools) break;
      // One span per tool call, GenAI `execute_tool`: the tool, the decision, and the headers that let
      // the MCP server's own spans join this trace. Arguments and results are never attributes.
      const toolSpan = deps.span.child(`${genai.OPERATION_EXECUTE_TOOL} ${call.name}`, {
        [genai.OPERATION_NAME]: genai.OPERATION_EXECUTE_TOOL,
        [genai.TOOL_NAME]: call.name,
        [genai.TOOL_CALL_ID]: call.id,
        [genai.TOOL_TYPE]: 'function',
        'tool.kind': tools.kindOf(call.name),
        'tool.resumed_after_approval':
          roundResume !== undefined && round.index === roundResume.round.index,
      });
      try {
        // Set only for the one call that a human just decided on.
        const decision =
          roundResume && round.index === roundResume.round.index ? roundResume : undefined;
        if (!decision) {
          yield {
            event: 'tool_call',
            data: { id: call.id, name: call.name, arguments: call.arguments },
          };
        }

        const record = (args: Record<string, unknown>, decided: Decision) => {
          toolSpan.setAttributes({
            'tool.decision': decided.decision,
            'tool.decided_by': decided.decidedBy,
            'tool.reason': decided.reason,
          });
          if (decided.decision === 'error') toolSpan.fail(decided.reason ?? 'tool_error');
          return deps.audit.record({
            userSub: userId,
            userRoles: deps.roles,
            tool: call.name.slice(0, 100),
            args,
            requestId: deps.requestId,
            ...(deps.traceId ? { traceId: deps.traceId } : {}),
            ...decided,
          });
        };

        // The role check happens before anything else, including before asking a human to approve.
        const prepared = tools.prepare(call, (name) => deps.auth.canUse(deps.roles, name));
        let outcome: ToolOutcome;
        /** True when the text came from an MCP server: the only text that is untrusted. */
        let fromServer = false;
        if (!prepared.ready) {
          outcome = prepared.outcome; // forbidden, unknown tool or bad arguments
          await record(call.arguments, decisionOf(outcome, false));
        } else if (decision && !decision.approved) {
          outcome = { content: DECLINED, isError: true, summary: 'You declined this action.' };
          await record(decision.approvedArgs, {
            decision: 'denied',
            decidedBy: 'api',
            reason: 'user_declined',
          });
        } else if (decision) {
          // Run exactly what the human approved, with their approval's id as the idempotency key.
          outcome = await tools.run(prepared.tool, decision.approvedArgs, {
            userToken: deps.userToken,
            requestId: deps.requestId,
            idempotencyKey: decision.actionId,
            traceHeaders: toolSpan.propagationHeaders(),
            signal,
          });
          fromServer = true;
          await record(decision.approvedArgs, decisionOf(outcome, true));
        } else if (prepared.tool.kind === 'read') {
          outcome = await tools.run(prepared.tool, prepared.args, {
            userToken: deps.userToken,
            requestId: deps.requestId,
            traceHeaders: toolSpan.propagationHeaders(),
            signal,
          });
          fromServer = true;
          await record(prepared.args, decisionOf(outcome, true));
        } else {
          // A write: stop here and ask a human. Nothing is persisted; the state lives in Redis.
          const state: ResumeState = {
            transcript,
            round,
            iteration,
            usage,
            prompt: start.prompt,
            contextChunkIds: start.contextChunkIds,
            guard: start.guard,
          };
          const { actionId, expiresAt } = await tools.pending.create({
            userId,
            conversationId,
            tool: prepared.tool.name,
            args: prepared.args,
            payload: state,
          });
          toolSpan.setAttributes({ 'tool.decision': 'confirmation_required' });
          yield {
            event: 'confirmation_required',
            data: {
              actionId,
              tool: prepared.tool.name,
              argsSummary: tools.summarizeArgs(prepared.args),
              expiresAt: expiresAt.toISOString(),
            },
          };
          return;
        }

        // What an MCP server returned is untrusted: scan it, and wrap it so the model sees where it
        // starts and ends. Our own messages (refusals, "unknown tool") are not.
        let content = outcome.content;
        let { summary, isError } = outcome;
        if (fromServer) {
          const guarded = deps.turn.guardToolOutput(call.name, outcome.content);
          content = guarded.content;
          if (guarded.withheld) {
            logger.warn(
              { conversationId, tool: call.name, rules: guarded.verdict.hits.map((h) => h.id) },
              'tool output withheld: suspected injected instructions',
            );
            toolSpan.setAttributes({
              'guardrails.tool_output': 'withheld',
              'guardrails.rule_ids': guarded.verdict.hits.map((h) => h.id),
            });
            await recordGuardrail(deps.audit, deps, 'tool_output', {
              decision: 'denied',
              reason: 'injection_in_tool_output',
              args: {
                tool: call.name.slice(0, 100),
                score: guarded.verdict.score,
                rules: guarded.verdict.hits.map((h) => h.id),
              },
            });
            summary =
              'The tool output was withheld because it looked like an attempt to manipulate the assistant.';
            isError = true;
          }
        }
        yield {
          event: 'tool_result',
          data: { id: call.id, name: call.name, result: summary, isError },
        };
        round.results.push({ callId: call.id, name: call.name, content });
      } finally {
        toolSpan.end();
      }
    }

    // ---- the round is complete: store it and show the model what happened ----
    const asked: Msg = { role: 'assistant', content: round.assistantText, toolCalls: round.calls };
    await conversations.append(userId, conversationId, {
      role: 'assistant',
      content: round.assistantText,
      toolCalls: round.calls,
      prompt: start.prompt,
      ...whoWroteIt(deps, progress),
    });
    transcript.push(asked);
    for (const r of round.results) {
      await conversations.append(userId, conversationId, {
        role: 'tool',
        content: r.content,
        toolCallId: r.callId,
        toolName: r.name,
        ...(deps.traceId ? { traceId: deps.traceId } : {}),
      });
      transcript.push({ role: 'tool', content: r.content, toolCallId: r.callId, toolName: r.name });
    }
    progress.partialAnswer = '';
  }
}
