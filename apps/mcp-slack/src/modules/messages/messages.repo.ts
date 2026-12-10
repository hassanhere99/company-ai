import { and, eq } from 'drizzle-orm';
import type { Db } from '@company-ai/mcp-kit';
import { messages } from './messages.schema.js';
import type { SlackMessage } from './messages.types.js';

const columns = {
  id: messages.id,
  channel: messages.channel,
  text: messages.text,
  authorEmail: messages.authorEmail,
  createdAt: messages.createdAt,
};

const toMessage = (r: {
  id: string;
  channel: string;
  text: string;
  authorEmail: string;
  createdAt: Date;
}): SlackMessage => ({ ...r, createdAt: r.createdAt.toISOString() });

/** The only file that queries `slack.messages`. */
export function createMessagesRepo(db: Db) {
  return {
    async findByIdempotencyKey(email: string, key: string): Promise<SlackMessage | undefined> {
      const [row] = await db
        .select(columns)
        .from(messages)
        .where(and(eq(messages.authorEmail, email), eq(messages.idempotencyKey, key)));
      return row && toMessage(row);
    },

    /** Insert unless this (author, key) exists; the unique constraint settles races. */
    async insertOnce(input: {
      authorEmail: string;
      channel: string;
      text: string;
      idempotencyKey: string;
    }): Promise<SlackMessage | undefined> {
      const [row] = await db
        .insert(messages)
        .values(input)
        .onConflictDoNothing({ target: [messages.authorEmail, messages.idempotencyKey] })
        .returning(columns);
      return row && toMessage(row);
    },
  };
}
