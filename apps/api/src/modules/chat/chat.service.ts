import { createHash } from 'node:crypto';
import type { ChatRequest, Role, SseEvent } from '@company-ai/contracts';
import { AppError } from '../../core/errors.js';
import type { Logger } from '../../core/logger.js';
import { withSpan, type Span } from '../../core/telemetry.js';
import type { AuditService } from '../audit/index.js';
import type { AuthService } from '../auth/index.js';
import type { CacheLookup, CacheService } from '../cache/index.js';
import type { ConversationsService, StoredMessage } from '../conversations/index.js';
import { findEmails, redactText, type GuardrailsService, type Turn } from '../guardrails/index.js';
import type { LimitsService, Lock } from '../limits/index.js';
import { LLMAbortedError, type LLMProvider, type Msg } from '../llm/index.js';
import type { PromptsService } from '../prompts/index.js';
import type { RagService } from '../rag/index.js';
import {
  hasStrongContext,
  route,
  routeResumedToolTurn,
  type RouteDecision,
  type RouterConfig,
} from '../router/index.js';
import type { ToolsService } from '../tools/index.js';
import type { UsageService } from '../usage/index.js';
import { buildPrompt } from './chat.context.js';
import { toClientError } from './chat.errors.js';
import { recordGuardrail } from './chat.guardrails.js';
import {
  newProgress,
  ResumeStateSchema,
  runToolLoop,
  type LoopDeps,
  type ModelCallInfo,
  type Progress,
  whoWroteIt,
} from './chat.loop.js';
import { replayThroughGuard } from './chat.replay.js';

export interface ChatServiceDeps {
  llm: LLMProvider;
  /** `gen_ai.provider.name` of the model spans: `ollama`, `fake`. */
  providerName?: string;
  conversations: ConversationsService;
  /** `MODEL_SMALL`: answers the turns the router sends to the small tier. Is never shown tools. */
  smallModel: string;
  /** `MODEL_BIG`: the other tier, and the only one shown tools (small models call them badly). */
  bigModel: string;
  /** What the router weighs: strong score, long message, long conversation, chunks for small. */
  routerConfig: RouterConfig;
  /**
   * The answer cache. Optional: without it every question reaches a model. `generation` is the
   * knowledge base's version (`rag.generation()`): it is part of the cache scope.
   */
  cache?: {
    service: Pick<CacheService, 'lookup' | 'store'>;
    generation: () => Promise<number>;
  };
  /** One row per model call and cache hit. Optional. */
  usage?: Pick<UsageService, 'record'>;
  /** Rate limit, daily token budget and the conversation lock. Optional: without it nothing is limited. */
  limits?: Pick<LimitsService, 'checkRequest' | 'recordTokens' | 'lockConversation'>;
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
    /** The request's root span: every step of the turn is a child of it, and its trace id is stored. */
    span: Span;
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
    /** The confirming request's root span. */
    span: Span;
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
  providerName,
  conversations,
  smallModel,
  bigModel,
  routerConfig,
  cache,
  usage,
  limits,
  llm,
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
    ctx: {
      userId: string;
      conversationId: string;
      traceId: string | undefined;
      signal: AbortSignal;
      logger: Logger;
    },
    promptTrace: { version: string; hash: string },
    contextChunkIds: () => string[],
  ): AsyncGenerator<SseEvent> {
    const { userId, conversationId, signal, logger } = ctx;
    const progress = newProgress();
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
            ...whoWroteIt(ctx, progress),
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

  /** Hold the conversation lock for as long as the stream lives, and free it however the stream ends. */
  async function* holding(
    lock: Lock | undefined,
    inner: AsyncGenerator<SseEvent>,
  ): AsyncGenerator<SseEvent> {
    // Only now, when someone starts reading: a stream nobody reads must not keep its lock alive.
    lock?.keepAlive();
    try {
      yield* inner;
    } finally {
      await lock?.release();
    }
  }

  /** Writes the usage row and the token-budget entry of one model call. Neither may fail the chat. */
  const modelCallRecorder =
    (ctx: {
      userId: string;
      requestId: string;
      conversationId: string;
      traceId: string | undefined;
      cacheResult: 'miss' | 'skipped';
    }) =>
    async (call: ModelCallInfo): Promise<void> => {
      const tokens = call.usage.promptTokens + call.usage.completionTokens;
      await Promise.all([
        usage?.record({
          requestId: ctx.requestId,
          userSub: ctx.userId,
          conversationId: ctx.conversationId,
          model: call.model,
          route: call.tier,
          reason: call.reason,
          promptTokens: call.usage.promptTokens,
          completionTokens: call.usage.completionTokens,
          latencyMs: call.latencyMs,
          cacheResult: ctx.cacheResult,
          escalated: call.escalated,
          outcome: call.outcome,
          ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
        }),
        limits?.recordTokens(ctx.userId, tokens),
      ]);
    };

  const loopDeps = (input: {
    span: Span;
    userId: string;
    userToken: string;
    roles: Role[];
    requestId: string;
    traceId: string | undefined;
    conversationId: string;
    turn: Turn;
    signal: AbortSignal;
    logger: Logger;
    route: RouteDecision;
    strongContext: boolean;
    cacheResult: 'miss' | 'skipped';
  }): LoopDeps => ({
    llm,
    conversations,
    tools,
    smallModel,
    bigModel,
    maxIterations: maxToolIterations,
    providerName,
    auth,
    audit,
    onModelCall: modelCallRecorder(input),
    ...input,
  });

  return {
    async start({
      userId,
      userName,
      email,
      userToken,
      roles,
      requestId,
      request,
      span,
      signal,
      logger,
    }) {
      const traceId = span.traceId;
      // Before any work: a user over their limit costs a Redis call, not a database or a model call.
      // One turn at a time: a second concurrent turn in this conversation gets a 409 at the lock.
      const limitsSpan = span.child('limits', { 'limits.enabled': limits !== undefined });
      let conversationId: string;
      let lock: Lock | undefined;
      try {
        await limits?.checkRequest(userId);
        conversationId = request.conversationId ?? (await conversations.create(userId)).id;
        lock = await limits?.lockConversation(userId, conversationId);
        limitsSpan.setAttributes({ 'limits.result': 'allowed' });
      } catch (err) {
        limitsSpan.setAttributes({ 'limits.result': err instanceof AppError ? err.code : 'error' });
        limitsSpan.fail(err);
        throw err;
      } finally {
        limitsSpan.end();
      }
      try {
        const history = request.conversationId
          ? await conversations.loadHistory(userId, conversationId)
          : [];

        // Store the question first: if the model fails or the process dies, it is not lost.
        await conversations.append(userId, conversationId, {
          role: 'user',
          content: request.message,
          ...(traceId ? { traceId } : {}),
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
        const auditCtx = { userId, roles, requestId, traceId };

        async function* events(progress: Progress): AsyncGenerator<SseEvent> {
          const startedAt = performance.now();
          // Before anything else: a blocked message costs no cache lookup, no retrieval, no model call,
          // and is never stored or served from the cache.
          const verdict = await withSpan(span, 'guardrails.input', undefined, async (s) => {
            const v = await guardrails.checkInput(request.message, { signal, logger });
            s.setAttributes({
              'guardrails.decision': v.decision,
              'guardrails.score': v.score,
              'guardrails.rule_ids': v.rules,
              'guardrails.classifier': v.classifier,
              'guardrails.language': v.language,
            });
            return v;
          });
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
              ...(traceId ? { traceId } : {}),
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

          // ---- the cache: only a first, unflagged turn asks it, and only a first one may fill it
          let scope:
            { roles: Role[]; generation: number; promptHash: string; language: string } | undefined;
          let lookup: CacheLookup = {};
          if (cache && history.length === 0 && !flagged) {
            try {
              scope = {
                roles,
                generation: await cache.generation(),
                promptHash: promptTrace.hash,
                language: verdict.language,
              };
            } catch (err) {
              logger.warn({ err }, 'knowledge base generation unavailable: not using the cache');
            }
          }
          const cacheSpan = span.child('cache.lookup');
          if (cache && scope) {
            try {
              lookup = await cache.service.lookup({
                ...scope,
                message: request.message,
                models: [...new Set([smallModel, bigModel])],
                signal,
              });
            } catch (err) {
              cacheSpan.fail(err);
              cacheSpan.end();
              throw err;
            }
            cacheSpan.setAttributes({
              'cache.result': lookup.hit ? lookup.hit.kind : 'miss',
              'cache.similarity': lookup.hit?.similarity,
              'cache.semantic_embedded': lookup.queryEmbedding !== undefined,
            });
            cacheSpan.end();
            if (lookup.hit) {
              const { hit } = lookup;
              logger.info(
                { conversationId, kind: hit.kind, similarity: hit.similarity },
                'answered from the cache',
              );
              for (const citation of hit.citations) yield { event: 'citation', data: citation };
              // The cached text is replayed through this request's own output guard.
              const sent = yield* replayThroughGuard(turn, audit, auditCtx, hit.answer);
              const saved = await conversations.append(userId, conversationId, {
                role: 'assistant',
                content: sent,
                cached: true,
                prompt: promptTrace,
                contextChunkIds: hit.citations.map((c) => c.chunkId),
                // The model that wrote the cached text; no router tier, nothing was routed.
                model: hit.model,
                ...(traceId ? { traceId } : {}),
              });
              await usage?.record({
                requestId,
                userSub: userId,
                conversationId,
                model: hit.model,
                reason: `cache_${hit.kind}`,
                promptTokens: 0,
                completionTokens: 0,
                latencyMs: Math.round(performance.now() - startedAt),
                cacheResult: hit.kind,
                ...(traceId ? { traceId } : {}),
              });
              yield {
                event: 'done',
                data: {
                  conversationId,
                  messageId: saved.id,
                  usage: { promptTokens: 0, completionTokens: 0 },
                  cached: true,
                },
              };
              return;
            }
          }
          const cacheResult = scope ? 'miss' : 'skipped';
          if (!scope) {
            cacheSpan.setAttributes({
              'cache.result': 'skipped',
              'cache.skipped_because': !cache
                ? 'disabled'
                : flagged
                  ? 'flagged_input'
                  : history.length > 0
                    ? 'follow_up'
                    : 'generation_unavailable',
            });
            cacheSpan.end();
          }

          const retrieved = await withSpan(
            span,
            'rag.retrieve',
            { 'rag.roles': roles },
            async (s) => {
              const chunks = await rag.retrieve(request.message, {
                roles,
                ...(lookup.queryEmbedding ? { queryEmbedding: lookup.queryEmbedding } : {}),
              });
              s.setAttributes({
                'rag.chunk_count': chunks.length,
                'rag.top_score': chunks.reduce((best, c) => Math.max(best, c.score), 0),
                'rag.chunk_ids': chunks.map((c) => c.chunkId),
              });
              return chunks;
            },
          );

          // ---- the router: which model answers this turn
          const retrieval = {
            topScore: retrieved.reduce((best, c) => Math.max(best, c.score), 0),
            relevantChunks: retrieved.length,
          };
          const shown = (tools?.definitions() ?? []).filter((d) => auth.canUse(roles, d.name));
          const reads = shown.filter((d) => tools?.kindOf(d.name) === 'read').length;
          const routerSpan = span.child('router');
          const decision = route(
            {
              message: request.message,
              historyMessages: history.length,
              retrieval,
              tools: { read: reads, write: shown.length - reads },
            },
            routerConfig,
          );
          routerSpan.setAttributes({
            'router.model': decision.model,
            'router.reason': decision.reason,
            'router.tools_shown': shown.length,
            'router.top_score': retrieval.topScore,
            'router.history_messages': history.length,
          });
          routerSpan.end();
          logger.info(
            { conversationId, model: decision.model, reason: decision.reason, ...retrieval },
            'routed',
          );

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
          const citations = fitted.kept.map((c, i) => ({
            n: i + 1,
            documentId: c.documentId,
            chunkId: c.chunkId,
            title: c.title,
            headingPath: c.headingPath,
            score: c.score,
          }));
          // Sources first, so the client can show them while the answer is still being written.
          for (const citation of citations) yield { event: 'citation', data: citation };
          yield* runToolLoop(
            loopDeps({
              span,
              userId,
              userToken,
              roles,
              requestId,
              traceId,
              conversationId,
              turn,
              signal,
              logger,
              route: decision,
              strongContext: hasStrongContext(retrieval, routerConfig),
              cacheResult,
            }),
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

          // ---- the answer is out: store it if (and only if) it may be shared
          if (cache && scope && progress.model) {
            const storeSpan = span.child('cache.store');
            const stored = await cache.service.store({
              ...scope,
              message: request.message,
              model: progress.model,
              // What is shared is what no asker's own email survives in.
              answer: redactText(progress.partialAnswer).text,
              citations,
              facts: {
                historyMessages: history.length,
                inputDecision: verdict.decision,
                toolCalls: progress.toolCalls,
                completion: progress.leaked
                  ? 'canary_cut'
                  : progress.completed
                    ? 'completed'
                    : 'error',
                answer: progress.partialAnswer,
                askerIdentifiers: [userName, email],
              },
              ...(lookup.queryEmbedding ? { queryEmbedding: lookup.queryEmbedding } : {}),
            });
            storeSpan.setAttributes({
              'cache.stored': stored.cacheable && !('failed' in stored),
              'cache.not_cacheable_reason': stored.cacheable ? undefined : stored.reason,
            });
            storeSpan.end();
            logger.debug({ conversationId, stored }, 'cache store decision');
          }
        }

        return {
          conversationId,
          events: holding(
            lock,
            guarded(
              events,
              { userId, conversationId, traceId, signal, logger },
              promptTrace,
              () => contextChunkIds,
            ),
          ),
        };
      } catch (err) {
        await lock?.release();
        throw err;
      }
    },

    async confirm({
      userId,
      userToken,
      roles,
      requestId,
      actionId,
      approve,
      span,
      signal,
      logger,
    }) {
      const traceId = span.traceId;
      if (!tools) throw AppError.notFound('Action not found');
      const limitsSpan = span.child('limits', { 'limits.enabled': limits !== undefined });
      try {
        await limits?.checkRequest(userId);
        limitsSpan.setAttributes({ 'limits.result': 'allowed' });
      } catch (err) {
        limitsSpan.setAttributes({ 'limits.result': err instanceof AppError ? err.code : 'error' });
        limitsSpan.fail(err);
        throw err;
      } finally {
        limitsSpan.end();
      }
      // The same lock as a new message in that conversation: an approval must not run while a turn is
      // still writing history. Peeked first, because consuming the action and then being refused
      // the lock would lose the action.
      const peeked = await tools.pending.peek(actionId, userId);
      const lock = peeked
        ? await limits?.lockConversation(userId, peeked.conversationId)
        : undefined;
      try {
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
          events: holding(
            lock,
            guarded(
              (progress) =>
                runToolLoop(
                  loopDeps({
                    span,
                    userId,
                    userToken,
                    roles,
                    requestId,
                    traceId,
                    conversationId,
                    // The same markers and canary as the request that proposed the action.
                    turn: guardrails.newTurn(state.data.guard),
                    signal,
                    logger,
                    route: routeResumedToolTurn(),
                    strongContext: false,
                    cacheResult: 'skipped',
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
              { userId, conversationId, traceId, signal, logger },
              state.data.prompt,
              () => state.data.contextChunkIds,
            ),
          ),
        };
      } catch (err) {
        await lock?.release();
        throw err;
      }
    },
  };
}
