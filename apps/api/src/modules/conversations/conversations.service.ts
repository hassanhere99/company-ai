import { AppError } from '../../core/errors.js';
import type { Db } from '../../core/db.js';
import { createConversationsRepo } from './conversations.repo.js';
import type {
  Conversation,
  MessageWithOwner,
  NewMessage,
  StoredMessage,
} from './conversations.types.js';

export interface ConversationsService {
  create(userId: string): Promise<Conversation>;
  /** Add a message. 404 if the conversation is missing or belongs to someone else. */
  append(userId: string, conversationId: string, message: NewMessage): Promise<StoredMessage>;
  /** Messages oldest first. 404 if the conversation is missing or belongs to someone else. */
  loadHistory(userId: string, conversationId: string): Promise<StoredMessage[]>;
  /**
   * Any message, whoever owns it, with the owner's id. NOT scoped to a user: only for an administrator's
   * investigation (`GET /admin/messages/:id/trace`), never for answering a user's own request.
   */
  findMessage(messageId: string): Promise<MessageWithOwner | undefined>;
  /** Everything stored while serving one trace (the turn's user message, tool rounds and answer). */
  listByTrace(traceId: string): Promise<StoredMessage[]>;
}

export function createConversationsService({ db }: { db: Db }): ConversationsService {
  const repo = createConversationsRepo(db);

  /**
   * Missing and "someone else's" look identical on purpose (404, same body), so a caller cannot
   * probe which conversation ids exist.
   */
  async function requireOwned(userId: string, conversationId: string): Promise<void> {
    const found = await repo.findConversation(conversationId);
    if (!found || found.userId !== userId) throw AppError.notFound('Conversation not found');
  }

  return {
    create: (userId) => repo.insertConversation(userId),

    async append(userId, conversationId, message) {
      await requireOwned(userId, conversationId);
      return repo.insertMessage(conversationId, message);
    },

    async loadHistory(userId, conversationId) {
      await requireOwned(userId, conversationId);
      return repo.listMessages(conversationId);
    },

    findMessage: (messageId) => repo.findMessage(messageId),

    listByTrace: (traceId) => repo.listByTrace(traceId),
  };
}
