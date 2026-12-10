import { PostMessageInputSchema } from '@company-ai/contracts';
import { requireCallerEmail, runTool, type Caller, type Logger } from '@company-ai/mcp-kit';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { MessagesService } from './messages.service.js';

export function registerMessageTools(
  mcp: McpServer,
  { service, caller, logger }: { service: MessagesService; caller: Caller; logger: Logger },
): void {
  mcp.registerTool(
    'post_message',
    {
      description: 'Post a message to a Slack channel as the calling employee.',
      inputSchema: PostMessageInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (input) =>
      runTool(
        () => service.post(requireCallerEmail(caller), input),
        (err) => logger.error({ err }, 'slack tool failed'),
      ),
  );
}
