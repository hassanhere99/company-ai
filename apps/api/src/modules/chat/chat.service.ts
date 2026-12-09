import type { ChatRequest, SseEvent, Usage } from '@company-ai/contracts';
import type { Logger } from '../../core/logger.js';
import type { ConversationsService } from '../conversations/index.js';
import { LLMAbortedError, type LLMProvider } from '../llm/index.js';
import type { PromptsService } from '../prompts/index.js';
import { fitToBudget } from './chat.context.js';
import { toClientError } from './chat.errors.js';

export interface ChatServiceDeps {
  llm: LLMProvider;
  conversations: ConversationsService;
  /** Which model answers. A router picks per request in layer 7. */
  model: string;
  prompts: PromptsService;
  /** Fills `{{company}}` and `{{assistantName}}` in the system prompt. */
  persona: { company: string; assistantName: string };
  /** Estimated tokens for system prompt + history + new message (see chat.context.ts). */
  contextBudgetTokens: number;
  /** Injected so tests can pin the date. Defaults to the real clock. */
  now?: () => Date;
}

export interface ChatTurn {
  conversationId: string;
  /** Token events, then exactly one done or error event (none if the client left). */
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
  persona,
  contextBudgetTokens,
  now = () => new Date(),
}: ChatServiceDeps): ChatService {
  return {
    async start({ userId, userName, request, signal, logger }) {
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
      const fitted = fitToBudget({
        system: prompt.text,
        history: history.map((m) => ({ role: m.role, content: m.content })),
        current: request.message,
        budgetTokens: contextBudgetTokens,
      });
      if (fitted.droppedMessages > 0 || fitted.overBudget) {
        logger.info(
          {
            conversationId,
            droppedMessages: fitted.droppedMessages,
            estimatedTokens: fitted.estimatedTokens,
            overBudget: fitted.overBudget,
          },
          'history trimmed to fit the context budget',
        );
      }
      const messages = fitted.messages;
      const promptTrace = { version: prompt.version, hash: prompt.hash };

      async function* events(): AsyncGenerator<SseEvent> {
        let answer = '';
        let usage: Usage = { promptTokens: 0, completionTokens: 0 };

        /** Keep what the model said so far, flagged so nobody mistakes it for a full answer. */
        const savePartial = async () => {
          if (!answer) return;
          await conversations
            .append(userId, conversationId, {
              role: 'assistant',
              content: answer,
              interrupted: true,
              prompt: promptTrace,
            })
            .catch((err: unknown) =>
              logger.error({ err, conversationId }, 'saving partial answer failed'),
            );
        };

        try {
          for await (const chunk of llm.chat({ model, messages, signal })) {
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
