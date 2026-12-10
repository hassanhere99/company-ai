import type { CreateTicketInput } from '@company-ai/contracts';
import { ToolError, type Db } from '@company-ai/mcp-kit';
import { createTicketsRepo } from './tickets.repo.js';
import type { CreatedTicket, Ticket } from './tickets.types.js';

export interface TicketsService {
  /**
   * Open a ticket for `email`. Calling again with the same idempotency key returns the first
   * ticket and writes nothing; the same key with other content is refused.
   */
  create(email: string, input: CreateTicketInput): Promise<CreatedTicket>;
  /** The caller's own tickets, newest first. */
  listMine(email: string): Promise<Ticket[]>;
}

export function createTicketsService({ db }: { db: Db }): TicketsService {
  const repo = createTicketsRepo(db);

  function replay(existing: Ticket, input: CreateTicketInput): CreatedTicket {
    const same =
      existing.summary === input.summary &&
      existing.description === input.description &&
      existing.priority === input.priority;
    if (!same) throw new ToolError('This idempotencyKey was already used for a different ticket.');
    return { ticket: existing, replayed: true };
  }

  return {
    async create(email, input) {
      const previous = await repo.findByIdempotencyKey(email, input.idempotencyKey);
      if (previous) return replay(previous, input);

      const inserted = await repo.insertOnce(email, input);
      if (inserted) return { ticket: inserted, replayed: false };

      // Lost a race against an identical call that committed first.
      const winner = await repo.findByIdempotencyKey(email, input.idempotencyKey);
      if (!winner) throw new Error('idempotency conflict without an existing ticket');
      return replay(winner, input);
    },

    listMine: (email) => repo.listByReporter(email),
  };
}
