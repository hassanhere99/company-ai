import { asc, eq } from 'drizzle-orm';
import type { Db } from '../../core/db.js';
import { conversations, messages } from './conversations.schema.js';
import type { Conversation, NewMessage, StoredMessage } from './conversations.types.js';

const messageColumns = {
  id: messages.id,
  conversationId: messages.conversationId,
  role: messages.role,
  content: messages.content,
  interrupted: messages.interrupted,
  cached: messages.cached,
  promptVersion: messages.promptVersion,
  promptHash: messages.promptHash,
  contextChunkIds: messages.contextChunkIds,
  toolCalls: messages.toolCalls,
  toolCallId: messages.toolCallId,
  toolName: messages.toolName,
  createdAt: messages.createdAt,
};

/** The only file that queries `conversations` and `messages`. */
export function createConversationsRepo(db: Db) {
  return {
    async insertConversation(userId: string): Promise<Conversation> {
      const [row] = await db.insert(conversations).values({ userId }).returning();
      if (!row) throw new Error('insert into conversations returned no row');
      return row;
    },

    async findConversation(id: string): Promise<Conversation | undefined> {
      const [row] = await db.select().from(conversations).where(eq(conversations.id, id));
      return row;
    },

    async insertMessage(conversationId: string, message: NewMessage): Promise<StoredMessage> {
      const [row] = await db
        .insert(messages)
        .values({
          conversationId,
          role: message.role,
          content: message.content,
          interrupted: message.interrupted ?? false,
          cached: message.cached ?? false,
          promptVersion: message.prompt?.version ?? null,
          promptHash: message.prompt?.hash ?? null,
          contextChunkIds: message.contextChunkIds ?? [],
          toolCalls: message.toolCalls ?? null,
          toolCallId: message.toolCallId ?? null,
          toolName: message.toolName ?? null,
        })
        .returning(messageColumns);
      if (!row) throw new Error('insert into messages returned no row');
      return row;
    },

    async listMessages(conversationId: string): Promise<StoredMessage[]> {
      return db
        .select(messageColumns)
        .from(messages)
        .where(eq(messages.conversationId, conversationId))
        .orderBy(asc(messages.seq));
    },
  };
}

export type ConversationsRepo = ReturnType<typeof createConversationsRepo>;
