import type { ChatRequest, SseEvent, Usage } from '@company-ai/contracts';
import type { Logger } from '../../core/logger.js';
import type { ConversationsService } from '../conversations/index.js';
import { LLMAbortedError, type LLMProvider } from '../llm/index.js';
import type { PromptsService } from '../prompts/index.js';
import type { RagService } from '../rag/index.js';
import { buildPrompt } from './chat.context.js';
import { toClientError } from './chat.errors.js';

export interface ChatServiceDeps {
  llm: LLMProvider;
  conversations: ConversationsService;
  /** Which model answers. A router picks per request in layer 7. */
  model: string;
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
    /** Decides which documents may be retrieved for this user. */
    roles: string[];
    request: ChatRequest;
    /** Aborted when the client disconnects. */
    signal: AbortSignal;
    logger: Logger;
  }): Promise<ChatTurn>;
}

export function createChatService({
  llm,
  conversations,
  model,
  prompts,
  rag,
  persona,
  contextBudgetTokens,
  now = () => new Date(),
}: ChatServiceDeps): ChatService {
  return {
    async start({ userId, userName, roles, request, signal, logger }) {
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
      const promptTrace = { version: prompt.version, hash: prompt.hash };

      async function* events(): AsyncGenerator<SseEvent> {
        let answer = '';
        let usage: Usage = { promptTokens: 0, completionTokens: 0 };
        /** Chunks the model was shown, in citation order. Stored with the answer. */
        let contextChunkIds: string[] = [];

        /** Keep what the model said so far, flagged so nobody mistakes it for a full answer. */
        const savePartial = async () => {
          if (!answer) return;
          await conversations
            .append(userId, conversationId, {
              role: 'assistant',
              content: answer,
              interrupted: true,
              prompt: promptTrace,
              contextChunkIds,
            })
            .catch((err: unknown) =>
              logger.error({ err, conversationId }, 'saving partial answer failed'),
            );
        };

        try {
          const retrieved = await rag.retrieve(request.message, { roles });
          const fitted = buildPrompt({
            system: prompt.text,
            history: history.map((m) => ({ role: m.role, content: m.content })),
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

          for await (const chunk of llm.chat({ model, messages: fitted.messages, signal })) {
            if (chunk.type === 'text') {
              answer += chunk.delta;
              yield { event: 'token', data: { text: chunk.delta } };
            } else if (chunk.type === 'done') {
              usage = chunk.usage;
            }
            // tool_call chunks cannot happen yet: no tools are offered until layer 4.
          }
          const saved = await conversations.append(userId, conversationId, {
            role: 'assistant',
            content: answer,
            prompt: promptTrace,
            contextChunkIds,
          });
          yield { event: 'done', data: { conversationId, messageId: saved.id, usage } };
        } catch (err) {
          await savePartial();
          if (signal.aborted || err instanceof LLMAbortedError) {
            logger.info({ conversationId, partialChars: answer.length }, 'client left mid-answer');
            return;
          }
          logger.error({ err, conversationId }, 'chat turn failed');
          yield { event: 'error', data: toClientError(err) };
        }
      }

      return { conversationId, events: events() };
    },
  };
}
