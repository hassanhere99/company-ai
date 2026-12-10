import { createHash } from 'node:crypto';
import type { ChatRequest, Role, SseEvent } from '@company-ai/contracts';
import { AppError } from '../../core/errors.js';
import type { Logger } from '../../core/logger.js';
import type { AuditService } from '../audit/index.js';
import type { AuthService } from '../auth/index.js';
import type { ConversationsService, StoredMessage } from '../conversations/index.js';
import { findEmails, type GuardrailsService, type Turn } from '../guardrails/index.js';
import { LLMAbortedError, type LLMProvider, type Msg } from '../llm/index.js';
import type { PromptsService } from '../prompts/index.js';
import type { RagService } from '../rag/index.js';
import type { ToolsService } from '../tools/index.js';
import { buildPrompt } from './chat.context.js';
import { toClientError } from './chat.errors.js';
import { recordGuardrail } from './chat.guardrails.js';
import { ResumeStateSchema, runToolLoop, type LoopDeps, type Progress } from './chat.loop.js';

export interface ChatServiceDeps {
  llm: LLMProvider;
  conversations: ConversationsService;
  /** Which model answers when no tools are offered. A router picks per request in layer 7. */
  model: string;
  /**
   * Which model answers when tools are offered (`MODEL_BIG`). Small models call tools badly: wrong
   * names, invented arguments. Layer 7's router will refine this choice.
   */
  toolModel: string;
  /** The MCP tools. Optional: without it (or with no server up) the chat is a plain Q&A. */
  tools?: ToolsService;
  /** Which tools each role is shown (`rbac.yaml`). */
  auth: Pick<AuthService, 'canUse'>;
  /** Where every tool-call and guardrail decision is recorded. */
  audit: Pick<AuditService, 'record'>;
  /** Injection checks, data markers, canary, redaction (layer 6). */
  guardrails: GuardrailsService;
  /** Most model calls one question may use while it keeps asking for tools. */
  maxToolIterations: number;
  prompts: PromptsService;
  /** Finds the company documents relevant to a question. */
  rag: Pick<RagService, 'retrieve'>;
  /** Fills `{{company}}` and `{{assistantName}}` in the system prompt. */
  persona: { company: string; assistantName: string };
  /** Estimated tokens for system prompt + history + new message (see chat.context.ts). */
  contextBudgetTokens: number;
  /** Injected so tests can pin the date. Defaults to the real clock. */
  now?: () => Date;
}

export interface ChatTurn {
  conversationId: string;
  /** Citation events, token events, then exactly one done or error event (none if the client left). */
  events: AsyncGenerator<SseEvent>;
}

export interface ChatService {
  /**
   * Validate access, store the user's message, then return the stream of events.
   * Throws a 404 AppError before streaming if the conversation is not the user's.
   */
  start(input: {
    userId: string;
    /** Shown to the model in the system prompt. */
    userName: string;
    /** The caller's own email: it may appear in answers, other people's are redacted. */
    email: string;
    /** From this request's token. Decide which documents are retrieved and which tools are offered. */
    roles: Role[];
    /** The HTTP request id, recorded with every tool decision. */
    requestId: string;
    /** This request's access token, exchanged for the MCP servers' own tokens when a tool runs. */
    userToken: string;
    request: ChatRequest;
    /** Aborted when the client disconnects. */
    signal: AbortSignal;
    logger: Logger;
  }): Promise<ChatTurn>;

  /**
   * Answer a `confirmation_required` event: approve or reject the pending write action, then carry
   * on the tool loop and stream the rest of the turn. Throws before streaming: 404 if the action is
   * unknown, expired or someone else's, 409 if it was already answered. The action is consumed
   * atomically, so concurrent calls cannot run it twice.
   */
  confirm(input: {
    userId: string;
    /** The CONFIRMING request's token: the one stored with a pending action is never used, there is none. */
    userToken: string;
    /** From the confirming request's token, not from when the action was proposed. */
    roles: Role[];
    requestId: string;
    actionId: string;
    approve: boolean;
    signal: AbortSignal;
    logger: Logger;
  }): Promise<ChatTurn>;
}

function toMsg(m: StoredMessage): Msg {
  return {
    role: m.role,
    content: m.content,
    ...(m.toolCalls ? { toolCalls: m.toolCalls } : {}),
    ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
    ...(m.toolName ? { toolName: m.toolName } : {}),
  };
}

export function createChatService({
  llm,
  conversations,
  model,
  toolModel,
  tools,
  auth,
  audit,
  guardrails,
  maxToolIterations,
  prompts,
  rag,
  persona,
  contextBudgetTokens,
  now = () => new Date(),
}: ChatServiceDeps): ChatService {
  /** Run the loop and turn any failure into the stream's last event, saving what was written. */
  async function* guarded(
    loop: (progress: Progress) => AsyncGenerator<SseEvent>,
    ctx: { userId: string; conversationId: string; signal: AbortSignal; logger: Logger },
    promptTrace: { version: string; hash: string },
    contextChunkIds: () => string[],
  ): AsyncGenerator<SseEvent> {
    const { userId, conversationId, signal, logger } = ctx;
    const progress: Progress = { partialAnswer: '' };
    try {
      yield* loop(progress);
    } catch (err) {
      // Keep what the model said so far, flagged so nobody mistakes it for a full answer.
      if (progress.partialAnswer) {
        await conversations
          .append(userId, conversationId, {
            role: 'assistant',
            content: progress.partialAnswer,
            interrupted: true,
            prompt: promptTrace,
            contextChunkIds: contextChunkIds(),
          })
          .catch((saveErr: unknown) =>
            logger.error({ err: saveErr, conversationId }, 'saving partial answer failed'),
          );
      }
      if (signal.aborted || err instanceof LLMAbortedError) {
        logger.info(
          { conversationId, partialChars: progress.partialAnswer.length },
          'client left mid-answer',
        );
        return;
      }
      logger.error({ err, conversationId }, 'chat turn failed');
      yield { event: 'error', data: toClientError(err) };
    }
  }

  const loopDeps = (input: {
    userId: string;
    userToken: string;
    roles: Role[];
    requestId: string;
    conversationId: string;
    turn: Turn;
    signal: AbortSignal;
    logger: Logger;
  }): LoopDeps => ({
    llm,
    conversations,
    tools,
    toolModel,
    model,
    maxIterations: maxToolIterations,
    auth,
    audit,
    ...input,
  });

  return {
    async start({ userId, userName, email, userToken, roles, requestId, request, signal, logger }) {
      const conversationId = request.conversationId ?? (await conversations.create(userId)).id;
      const history = request.conversationId
        ? await conversations.loadHistory(userId, conversationId)
        : [];

      // Store the question first: if the model fails or the process dies, it is not lost.
      await conversations.append(userId, conversationId, {
        role: 'user',
        content: request.message,
      });

      const prompt = prompts.render({
        ...persona,
        userName,
        today: now().toISOString().slice(0, 10),
      });
      // What the model is told = the prompt template + this layer's static text. One hash names both.
      const promptTrace = {
        version: `${prompt.version}+${guardrails.promptTrace.version}`,
        hash: createHash('sha256')
          .update(`${prompt.hash}\n${guardrails.promptTrace.hash}`)
          .digest('hex'),
      };
      /** Chunks the model was shown, in citation order. Stored with the answer. */
      let contextChunkIds: string[] = [];
      const auditCtx = { userId, roles, requestId };

      async function* events(progress: Progress): AsyncGenerator<SseEvent> {
        // Before anything else: a blocked message costs no retrieval, no embedding, no model call.
        const verdict = await guardrails.checkInput(request.message, { signal, logger });
        if (verdict.decision === 'block') {
          logger.warn(
            { conversationId, score: verdict.score, rules: verdict.rules },
            'message blocked by the injection guardrail',
          );
          await recordGuardrail(audit, auditCtx, 'input', {
            decision: 'denied',
            reason: 'injection_blocked',
            args: { score: verdict.score, rules: verdict.rules, classifier: verdict.classifier },
          });
          // A product answer, not a failure: ordinary tokens and a `done`, not an `error` event.
          const refusal = guardrails.refusal(request.message);
          const saved = await conversations.append(userId, conversationId, {
            role: 'assistant',
            content: refusal,
            prompt: promptTrace,
            contextChunkIds: [],
          });
          for (const piece of refusal.match(/\S+\s*/g) ?? []) {
            yield { event: 'token', data: { text: piece } };
          }
          yield {
            event: 'done',
            data: {
              conversationId,
              messageId: saved.id,
              usage: { promptTokens: 0, completionTokens: 0 },
              cached: false,
            },
          };
          return;
        }
        const flagged = verdict.decision === 'flag';
        if (flagged) {
          logger.info(
            { conversationId, score: verdict.score, rules: verdict.rules },
            'message flagged by the injection guardrail',
          );
          await recordGuardrail(audit, auditCtx, 'input', {
            decision: 'allowed',
            reason: 'injection_flagged',
            args: { score: verdict.score, rules: verdict.rules, classifier: verdict.classifier },
          });
        }
        const turn = guardrails.newTurn({
          flagged,
          language: verdict.language,
          // Emails the caller typed may be echoed back; anyone else's is redacted from the answer.
          allowedEmails: [...(email ? [email] : []), ...findEmails(request.message)],
        });

        const retrieved = await rag.retrieve(request.message, { roles });
        const fitted = buildPrompt({
          system: `${prompt.text}\n\n${turn.systemAppendix()}`,
          markChunk: (chunk, text) => turn.spotlight('document', chunk.sourcePath, text),
          history: history.map(toMsg),
          question: request.message,
          chunks: retrieved,
          budgetTokens: contextBudgetTokens,
        });
        if (fitted.droppedChunks > 0 || fitted.droppedMessages > 0 || fitted.overBudget) {
          logger.info(
            {
              conversationId,
              droppedChunks: fitted.droppedChunks,
              droppedMessages: fitted.droppedMessages,
              estimatedTokens: fitted.estimatedTokens,
              overBudget: fitted.overBudget,
            },
            'context trimmed to fit the budget',
          );
        }
        contextChunkIds = fitted.kept.map((c) => c.chunkId);
        // Sources first, so the client can show them while the answer is still being written.
        for (const [i, c] of fitted.kept.entries()) {
          yield {
            event: 'citation',
            data: {
              n: i + 1,
              documentId: c.documentId,
              chunkId: c.chunkId,
              title: c.title,
              headingPath: c.headingPath,
              score: c.score,
            },
          };
        }
        yield* runToolLoop(
          loopDeps({ userId, userToken, roles, requestId, conversationId, turn, signal, logger }),
          {
            transcript: fitted.messages,
            iteration: 0,
            usage: { promptTokens: 0, completionTokens: 0 },
            prompt: promptTrace,
            contextChunkIds,
            guard: turn.state,
          },
          progress,
        );
      }

      return {
        conversationId,
        events: guarded(
          events,
          { userId, conversationId, signal, logger },
          promptTrace,
          () => contextChunkIds,
        ),
      };
    },

    async confirm({ userId, userToken, roles, requestId, actionId, approve, signal, logger }) {
      if (!tools) throw AppError.notFound('Action not found');
      const consumed = await tools.pending.consume(actionId, userId);
      if (consumed.status === 'already_used') {
        throw new AppError('conflict', 409, 'This action has already been answered');
      }
      if (consumed.status !== 'ok') throw AppError.notFound('Action not found or expired');

      const { action } = consumed;
      const state = ResumeStateSchema.safeParse(action.payload);
      if (!state.success) {
        logger.error({ actionId }, 'pending action holds an unreadable state');
        throw AppError.notFound('Action not found or expired');
      }
      const { conversationId } = action;
      logger.info(
        { actionId, tool: action.tool, approve, conversationId },
        'write action answered',
      );

      return {
        conversationId,
        events: guarded(
          (progress) =>
            runToolLoop(
              loopDeps({
                userId,
                userToken,
                roles,
                requestId,
                conversationId,
                // The same markers and canary as the request that proposed the action.
                turn: guardrails.newTurn(state.data.guard),
                signal,
                logger,
              }),
              {
                transcript: state.data.transcript,
                iteration: state.data.iteration,
                usage: state.data.usage,
                prompt: state.data.prompt,
                contextChunkIds: state.data.contextChunkIds,
                guard: state.data.guard,
                resume: {
                  round: state.data.round,
                  actionId,
                  approved: approve,
                  approvedArgs: action.args,
                },
              },
              progress,
            ),
          { userId, conversationId, signal, logger },
          state.data.prompt,
          () => state.data.contextChunkIds,
        ),
      };
    },
  };
}
