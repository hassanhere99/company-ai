import { GetSalaryArgsSchema } from '@company-ai/contracts';
import { runTool, type Logger } from '@company-ai/mcp-kit';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { SalaryService } from './salary.service.js';

export function registerSalaryTools(
  mcp: McpServer,
  { service, logger }: { service: SalaryService; logger: Logger },
): void {
  mcp.registerTool(
    'get_salary',
    {
      description: 'Get the monthly salary of an employee, by work email.',
      inputSchema: GetSalaryArgsSchema,
      annotations: { readOnlyHint: true },
    },
    ({ employeeEmail }) =>
      runTool(
        () => service.get(employeeEmail),
        (err) => logger.error({ err }, 'salary tool failed'),
      ),
  );
}
