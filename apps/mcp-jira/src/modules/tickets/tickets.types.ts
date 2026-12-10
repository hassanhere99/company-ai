import type { TicketPriority } from '@company-ai/contracts';

export interface Ticket {
  id: string;
  /** Human-facing key, e.g. "ACME-12". */
  key: string;
  reporterEmail: string;
  summary: string;
  description: string;
  priority: TicketPriority;
  status: string;
  createdAt: string;
}

export interface CreatedTicket {
  ticket: Ticket;
  /** True when this key had been used before: nothing new was written. */
  replayed: boolean;
}
