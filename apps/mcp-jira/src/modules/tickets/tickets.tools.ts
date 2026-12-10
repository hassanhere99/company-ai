import { CreateTicketInputSchema, ListMyTicketsArgsSchema } from '@company-ai/contracts';
import { runTool, type Caller, type Logger } from '@company-ai/mcp-kit';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { TicketsService } from './tickets.service.js';

export function registerTicketTools(
  mcp: McpServer,
  { service, caller, logger }: { service: TicketsService; caller: Caller; logger: Logger },
): void {
  const onUnexpected = (err: unknown) => logger.error({ err }, 'ticket tool failed');

  mcp.registerTool(
    'create_ticket',
    {
      description:
        'Raise an IT/helpdesk ticket for the calling employee (for example a slow laptop or no VPN).',
      inputSchema: CreateTicketInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (input) => runTool('create_ticket', () => service.create(caller, input), onUnexpected),
  );

  mcp.registerTool(
    'list_my_tickets',
    {
      description: "List the calling employee's own tickets, newest first.",
      inputSchema: ListMyTicketsArgsSchema,
      annotations: { readOnlyHint: true },
    },
    () => runTool('list_my_tickets', () => service.listMine(caller), onUnexpected),
  );
}
