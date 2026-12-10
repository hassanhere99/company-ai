import type { AuditService } from '../audit/index.js';
import type { ConversationsService } from '../conversations/index.js';
import type { RagService } from '../rag/index.js';
import type { UsageService } from '../usage/index.js';
import type { MessageTrace } from './traces.types.js';

export interface TracesServiceDeps {
  conversations: Pick<ConversationsService, 'findMessage' | 'listByTrace'>;
  usage: Pick<UsageService, 'listByTrace'>;
  audit: Pick<AuditService, 'listByTrace'>;
  rag: Pick<RagService, 'describeChunks'>;
  /** Base URL of the Jaeger UI (`JAEGER_UI_URL`). */
  jaegerUiUrl: string;
}

export interface TracesService {
  /**
   * The answer to "why did it say that": model, route, prompt, cache result, sources, tool calls and
   * decisions of the request that stored this message. Undefined if there is no such message. Not
   * scoped to a user: the route that exposes it is for administrators only. It never returns message text.
   */
  forMessage(messageId: string): Promise<MessageTrace | undefined>;
}

export function createTracesService(deps: TracesServiceDeps): TracesService {
  const jaegerBase = deps.jaegerUiUrl.replace(/\/$/, '');
  return {
    async forMessage(messageId) {
      const message = await deps.conversations.findMessage(messageId);
      if (!message) return undefined;
      const { traceId } = message;
      const [sameTrace, llmCalls, audit, described] = await Promise.all([
        traceId ? deps.conversations.listByTrace(traceId) : Promise.resolve([message]),
        traceId ? deps.usage.listByTrace(traceId) : Promise.resolve([]),
        traceId ? deps.audit.listByTrace(traceId) : Promise.resolve([]),
        deps.rag.describeChunks(message.contextChunkIds),
      ]);

      // Match each tool call to the audit row for that tool, in order: the audit log has no call id.
      const decisions = new Map<string, string[]>();
      for (const row of audit) {
        decisions.set(row.tool, [...(decisions.get(row.tool) ?? []), row.decision]);
      }
      const toolCalls = sameTrace
        .flatMap((m) => m.toolCalls ?? [])
        .map((call) => ({
          id: call.id,
          name: call.name,
          decision: decisions.get(call.name)?.shift() ?? null,
        }));

      const found = new Set(described.map((c) => c.chunkId));
      return {
        messageId: message.id,
        conversationId: message.conversationId,
        role: message.role,
        createdAt: message.createdAt.toISOString(),
        model: message.model,
        route: message.route,
        prompt: { version: message.promptVersion, hash: message.promptHash },
        cached: message.cached,
        cacheResult: llmCalls[0]?.cacheResult ?? null,
        interrupted: message.interrupted,
        citations: described.map((c, i) => ({ n: i + 1, ...c })),
        missingChunkIds: message.contextChunkIds.filter((id) => !found.has(id)),
        toolCalls,
        llmCalls,
        audit: audit.map(({ at, tool, decision, decidedBy, reason, args }) => ({
          at,
          tool,
          decision,
          decidedBy,
          reason,
          args,
        })),
        traceId,
        jaegerUrl: traceId ? `${jaegerBase}/trace/${traceId}` : null,
      };
    },
  };
}
