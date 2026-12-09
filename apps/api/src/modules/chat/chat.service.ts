import type { ChatRequest, SseEvent, Usage } from '@company-ai/contracts';
import type { Logger } from '../../core/logger.js';
import type { ConversationsService } from '../conversations/index.js';
import { LLMAbortedError, type LLMProvider, type Msg } from '../llm/index.js';
import { toClientError } from './chat.errors.js';

export interface ChatServiceDeps {
  llm: LLMProvider;
  conversations: ConversationsService;
  /** Which model answers. A router picks per request in layer 7. */
  model: string;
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
    request: ChatRequest;
    /** Aborted when the client disconnects. */
    signal: AbortSignal;
    logger: Logger;
  }): Promise<ChatTurn>;
}

export function createChatService({ llm, conversations, model }: ChatServiceDeps): ChatService {
  return {
    async start({ userId, request, signal, logger }) {
      const conversationId = request.conversationId ?? (await conversations.create(userId)).id;
      const history = request.conversationId
        ? await conversations.loadHistory(userId, conversationId)
        : [];

      // Store the question first: if the model fails or the process dies, it is not lost.
      await conversations.append(userId, conversationId, {
        role: 'user',
        content: request.message,
      });

      const messages: Msg[] = [
        ...history.map((m) => ({ role: m.role, content: m.content })),
        { role: 'user', content: request.message },
      ];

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
