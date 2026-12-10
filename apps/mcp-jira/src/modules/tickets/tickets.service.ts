import type { CreateTicketInput } from '@company-ai/contracts';
import {
  ForbiddenError,
  requireCallerEmail,
  ToolError,
  type Caller,
  type Db,
} from '@company-ai/mcp-kit';
import { createTicketsRepo } from './tickets.repo.js';
import type { CreatedTicket, Ticket } from './tickets.types.js';

export interface TicketsService {
  /**
   * Open a ticket for the caller. Policy: interns may not open high-priority tickets (ask a
   * colleague or lower the priority). Calling again with the same idempotency key returns the first
   * ticket and writes nothing; the same key with other content is refused.
   */
  create(caller: Caller, input: CreateTicketInput): Promise<CreatedTicket>;
  /** The caller's own tickets, newest first. */
  listMine(caller: Caller): Promise<Ticket[]>;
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
    async create(caller, input) {
      const email = requireCallerEmail(caller);
      if (input.priority === 'high' && caller.roles.every((role) => role === 'intern')) {
        throw new ForbiddenError('Forbidden: interns may not open high-priority tickets.');
      }
      const previous = await repo.findByIdempotencyKey(email, input.idempotencyKey);
      if (previous) return replay(previous, input);

      const inserted = await repo.insertOnce(email, input);
      if (inserted) return { ticket: inserted, replayed: false };

      // Lost a race against an identical call that committed first.
      const winner = await repo.findByIdempotencyKey(email, input.idempotencyKey);
      if (!winner) throw new Error('idempotency conflict without an existing ticket');
      return replay(winner, input);
    },

    listMine: (caller) => repo.listByReporter(requireCallerEmail(caller)),
  };
}
