import { AppError } from '../../core/errors.js';
import type { Db } from '../../core/db.js';
import { createConversationsRepo } from './conversations.repo.js';
import type { Conversation, NewMessage, StoredMessage } from './conversations.types.js';

export interface ConversationsService {
  create(userId: string): Promise<Conversation>;
  /** Add a message. 404 if the conversation is missing or belongs to someone else. */
  append(userId: string, conversationId: string, message: NewMessage): Promise<StoredMessage>;
  /** Messages oldest first. 404 if the conversation is missing or belongs to someone else. */
  loadHistory(userId: string, conversationId: string): Promise<StoredMessage[]>;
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
  };
}
