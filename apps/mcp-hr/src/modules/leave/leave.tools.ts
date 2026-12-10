import { ApplyLeaveInputSchema, GetLeaveBalanceArgsSchema } from '@company-ai/contracts';
import { requireCallerEmail, runTool, type Caller, type Logger } from '@company-ai/mcp-kit';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { LeaveService } from './leave.service.js';

/** Register the leave tools on a per-request MCP server. `caller` is who asked. */
export function registerLeaveTools(
  mcp: McpServer,
  { service, caller, logger }: { service: LeaveService; caller: Caller; logger: Logger },
): void {
  const onUnexpected = (err: unknown) => logger.error({ err }, 'leave tool failed');

  mcp.registerTool(
    'get_leave_balance',
    {
      description:
        "Show the calling employee's remaining leave days per type (annual, sick, casual).",
      inputSchema: GetLeaveBalanceArgsSchema,
      annotations: { readOnlyHint: true },
    },
    () => runTool(() => service.balance(requireCallerEmail(caller)), onUnexpected),
  );

  mcp.registerTool(
    'apply_leave',
    {
      description:
        'Apply for leave for the calling employee, from startDate to endDate (both included). ' +
        'Weekends do not count. Rejected if the dates are in the past, reversed, or exceed the balance.',
      inputSchema: ApplyLeaveInputSchema,
      // Not read-only: it writes. Idempotent: the same idempotencyKey never writes twice.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (input) => runTool(() => service.apply(requireCallerEmail(caller), input), onUnexpected),
  );
}
