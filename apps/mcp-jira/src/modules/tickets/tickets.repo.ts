import { and, desc, eq } from 'drizzle-orm';
import type { CreateTicketInput } from '@company-ai/contracts';
import type { Db } from '@company-ai/mcp-kit';
import { tickets } from './tickets.schema.js';
import type { Ticket } from './tickets.types.js';

const columns = {
  id: tickets.id,
  number: tickets.number,
  reporterEmail: tickets.reporterEmail,
  summary: tickets.summary,
  description: tickets.description,
  priority: tickets.priority,
  status: tickets.status,
  createdAt: tickets.createdAt,
};

type Row = {
  id: string;
  number: number;
  reporterEmail: string;
  summary: string;
  description: string;
  priority: Ticket['priority'];
  status: string;
  createdAt: Date;
};

const toTicket = (r: Row): Ticket => ({
  id: r.id,
  key: `ACME-${r.number}`,
  reporterEmail: r.reporterEmail,
  summary: r.summary,
  description: r.description,
  priority: r.priority,
  status: r.status,
  createdAt: r.createdAt.toISOString(),
});

/** The only file that queries `jira.tickets`. */
export function createTicketsRepo(db: Db) {
  const byKey = (email: string, key: string) =>
    and(eq(tickets.reporterEmail, email), eq(tickets.idempotencyKey, key));

  return {
    async findByIdempotencyKey(email: string, key: string): Promise<Ticket | undefined> {
      const [row] = await db.select(columns).from(tickets).where(byKey(email, key));
      return row && toTicket(row);
    },

    /**
     * Insert unless this (reporter, key) already exists. The unique constraint settles races: of
     * two identical concurrent calls exactly one inserts, the other gets `undefined` back.
     */
    async insertOnce(email: string, input: CreateTicketInput): Promise<Ticket | undefined> {
      const [row] = await db
        .insert(tickets)
        .values({
          reporterEmail: email,
          summary: input.summary,
          description: input.description,
          priority: input.priority,
          idempotencyKey: input.idempotencyKey,
        })
        .onConflictDoNothing({ target: [tickets.reporterEmail, tickets.idempotencyKey] })
        .returning(columns);
      return row && toTicket(row);
    },

    async listByReporter(email: string): Promise<Ticket[]> {
      const rows = await db
        .select(columns)
        .from(tickets)
        .where(eq(tickets.reporterEmail, email))
        .orderBy(desc(tickets.number));
      return rows.map(toTicket);
    },
  };
}
