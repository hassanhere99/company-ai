import { asc, eq } from 'drizzle-orm';
import type { Db } from '../../core/db.js';
import { conversations, messages } from './conversations.schema.js';
import type {
  Conversation,
  MessageWithOwner,
  NewMessage,
  StoredMessage,
} from './conversations.types.js';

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
  model: messages.model,
  route: messages.route,
  traceId: messages.traceId,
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
          model: message.model ?? null,
          route: message.route ?? null,
          traceId: message.traceId ?? null,
        })
        .returning(messageColumns);
      if (!row) throw new Error('insert into messages returned no row');
      return row;
    },

    /** Any message by id, with the conversation's owner. For administrators only (not scoped to a user). */
    async findMessage(id: string): Promise<MessageWithOwner | undefined> {
      const [row] = await db
        .select({ ...messageColumns, ownerId: conversations.userId })
        .from(messages)
        .innerJoin(conversations, eq(conversations.id, messages.conversationId))
        .where(eq(messages.id, id));
      return row;
    },

    /** Every message stored while serving one trace, oldest first. */
    async listByTrace(traceId: string): Promise<StoredMessage[]> {
      return db
        .select(messageColumns)
        .from(messages)
        .where(eq(messages.traceId, traceId))
        .orderBy(asc(messages.seq));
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
