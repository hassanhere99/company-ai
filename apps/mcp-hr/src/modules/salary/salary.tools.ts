import { GetMySalaryArgsSchema, GetSalaryArgsSchema } from '@company-ai/contracts';
import { runTool, type Caller, type Logger } from '@company-ai/mcp-kit';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { SalaryService } from './salary.service.js';

export function registerSalaryTools(
  mcp: McpServer,
  { service, caller, logger }: { service: SalaryService; caller: Caller; logger: Logger },
): void {
  const onUnexpected = (err: unknown) => logger.error({ err }, 'salary tool failed');

  mcp.registerTool(
    'get_salary',
    {
      description: 'Get the monthly salary of an employee, by work email.',
      inputSchema: GetSalaryArgsSchema,
      annotations: { readOnlyHint: true },
    },
    ({ employeeEmail }) =>
      runTool('get_salary', () => service.get(caller, employeeEmail), onUnexpected),
  );

  mcp.registerTool(
    'get_my_salary',
    {
      description: "Get the calling employee's own monthly salary.",
      inputSchema: GetMySalaryArgsSchema,
      annotations: { readOnlyHint: true },
    },
    () => runTool('get_my_salary', () => service.getMine(caller), onUnexpected),
  );
}
