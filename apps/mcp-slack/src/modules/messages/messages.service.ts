import type { PostMessageInput } from '@company-ai/contracts';
import {
  callerHasRole,
  ForbiddenError,
  requireCallerEmail,
  ToolError,
  type Caller,
  type Db,
} from '@company-ai/mcp-kit';
import { createMessagesRepo } from './messages.repo.js';
import type { PostedMessage, SlackMessage } from './messages.types.js';

export interface MessagesService {
  /**
   * "Post" a message to a channel (a row in `slack.messages`). Calling again with the same
   * idempotency key returns the first message and writes nothing.
   * Policy: an intern may not post to #general; only hr and admin may post to #announcements.
   */
  post(caller: Caller, input: PostMessageInput): Promise<PostedMessage>;
}

const normaliseChannel = (channel: string) => `#${channel.replace(/^#/, '').toLowerCase()}`;

export function createMessagesService({ db }: { db: Db }): MessagesService {
  const repo = createMessagesRepo(db);

  function replay(existing: SlackMessage, channel: string, text: string): PostedMessage {
    if (existing.channel !== channel || existing.text !== text) {
      throw new ToolError('This idempotencyKey was already used for a different message.');
    }
    return { message: existing, replayed: true };
  }

  return {
    async post(caller, input) {
      const email = requireCallerEmail(caller);
      const channel = normaliseChannel(input.channel);
      if (channel === '#general' && caller.roles.every((role) => role === 'intern')) {
        throw new ForbiddenError('Forbidden: interns may not post to #general.');
      }
      if (channel === '#announcements' && !callerHasRole(caller, 'hr', 'admin')) {
        throw new ForbiddenError('Forbidden: only hr and admin may post to #announcements.');
      }
      const previous = await repo.findByIdempotencyKey(email, input.idempotencyKey);
      if (previous) return replay(previous, channel, input.text);

      const inserted = await repo.insertOnce({
        authorEmail: email,
        channel,
        text: input.text,
        idempotencyKey: input.idempotencyKey,
      });
      if (inserted) return { message: inserted, replayed: false };

      const winner = await repo.findByIdempotencyKey(email, input.idempotencyKey);
      if (!winner) throw new Error('idempotency conflict without an existing message');
      return replay(winner, channel, input.text);
    },
  };
}
