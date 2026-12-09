import { MCP_TOOL_ARGS } from '@company-ai/contracts';
import { randomUUID } from 'node:crypto';
import type { McpServerConfig } from '../../core/config.js';
import type { Logger } from '../../core/logger.js';
import type { Redis } from '../../core/redis.js';
import type { ToolDef } from '../llm/index.js';
import { createMcpConnector, type McpConnector, type RemoteTool } from './tools.client.js';
import { capOutput, summarize, summarizeArgs, textOf } from './tools.output.js';
import { createPendingActions } from './tools.pending.js';
import type {
  RegisteredTool,
  ServerStatus,
  ToolFailure,
  ToolOutcome,
  ToolsService,
} from './tools.types.js';

export interface ToolsServiceDeps {
  servers: McpServerConfig[];
  /** Layer-4 placeholder secret the MCP servers require. */
  serviceToken: string;
  redis: Redis;
  logger: Logger;
  /** Longest one tool call may take. */
  timeoutMs: number;
  /** Tool output sent to the model is cut to this length. */
  outputMaxChars: number;
  /** How long a human has to approve a write action. */
  confirmTtlSeconds: number;
  /** Wait between attempts to reach a server that was down. */
  retryMs: number;
  /** Longest one discovery attempt may take. */
  discoveryTimeoutMs?: number;
  /** Injectable for tests (an in-memory connector, a counting one). Defaults to real HTTP. */
  connector?: McpConnector;
  now?: () => Date;
}

interface ServerState {
  config: McpServerConfig;
  ok: boolean;
  tools: RegisteredTool[];
}

const IDEMPOTENCY_KEY_ARG = 'idempotencyKey';

/** The tool as the model sees it: namespaced, with the idempotency key hidden. */
function register(server: string, remote: RemoteTool): RegisteredTool {
  const schema = { ...remote.inputSchema };
  delete schema.$schema; // the model does not need it, and some providers reject it
  const properties = { ...((schema.properties as Record<string, unknown> | undefined) ?? {}) };
  const takesKey = IDEMPOTENCY_KEY_ARG in properties;
  delete properties[IDEMPOTENCY_KEY_ARG];
  const required = ((schema.required as string[] | undefined) ?? []).filter(
    (name) => name !== IDEMPOTENCY_KEY_ARG,
  );
  return {
    name: `${server}.${remote.name}`,
    server,
    remoteName: remote.name,
    description: remote.description,
    // Fail safe: only a tool that says it is read-only runs without a human's approval.
    kind: remote.readOnlyHint === true ? 'read' : 'write',
    parameters: { ...schema, properties, required },
    takesIdempotencyKey: takesKey,
  };
}

export function createToolsService(deps: ToolsServiceDeps): ToolsService {
  const { logger } = deps;
  const connector = deps.connector ?? createMcpConnector({ serviceToken: deps.serviceToken });
  const discoveryTimeoutMs = deps.discoveryTimeoutMs ?? 5000;
  const servers = new Map<string, ServerState>(
    deps.servers.map((config) => [config.name, { config, ok: false, tools: [] }]),
  );
  const retryTimers = new Set<NodeJS.Timeout>();
  let stopped = false;

  const pending = createPendingActions({
    redis: deps.redis,
    ttlSeconds: deps.confirmTtlSeconds,
    now: deps.now,
    onTampered: (actionId) =>
      logger.error({ actionId }, 'pending action failed its integrity check'),
  });

  /** One discovery attempt. Returns whether the server is up now. */
  async function discover(state: ServerState): Promise<boolean> {
    try {
      const remote = await connector.listTools(state.config, {
        signal: AbortSignal.timeout(discoveryTimeoutMs),
      });
      state.tools = remote.map((t) => register(state.config.name, t));
      state.ok = true;
      logger.info(
        { server: state.config.name, tools: state.tools.map((t) => t.name) },
        'mcp tools discovered',
      );
      return true;
    } catch (err) {
      state.ok = false;
      state.tools = [];
      logger.warn(
        { err, server: state.config.name },
        'mcp server unreachable: its tools are unavailable, will retry',
      );
      return false;
    }
  }

  function scheduleRetry(state: ServerState): void {
    if (stopped) return;
    const timer = setTimeout(() => {
      retryTimers.delete(timer);
      void discover(state).then((up) => {
        if (!up) scheduleRetry(state);
      });
    }, deps.retryMs);
    timer.unref();
    retryTimers.add(timer);
  }

  const allTools = () => [...servers.values()].flatMap((s) => s.tools);
  const findTool = (name: string) => allTools().find((t) => t.name === name);

  function outcome(
    failure: ToolFailure | undefined,
    content: string,
    rawLength = content.length,
  ): ToolOutcome {
    const isError = failure !== undefined;
    return {
      content: capOutput(content, deps.outputMaxChars),
      isError,
      ...(failure ? { failure } : {}),
      summary: summarize(isError, failure, rawLength),
    };
  }

  return {
    async start() {
      await Promise.all(
        [...servers.values()].map(async (state) => {
          if (!(await discover(state))) scheduleRetry(state);
        }),
      );
    },

    stop() {
      stopped = true;
      for (const timer of retryTimers) clearTimeout(timer);
      retryTimers.clear();
    },

    definitions(): ToolDef[] {
      return allTools().map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
    },

    prepare(call) {
      const tool = findTool(call.name);
      if (!tool) {
        const names = allTools().map((t) => t.name);
        return {
          ready: false,
          outcome: outcome(
            'unknown_tool',
            `There is no tool called "${call.name}". Available tools: ${names.join(', ') || '(none)'}.`,
          ),
        };
      }
      // The same zod schema the server validates with, so a bad call is caught before any request.
      const schema = (
        MCP_TOOL_ARGS as Record<string, (typeof MCP_TOOL_ARGS)[keyof typeof MCP_TOOL_ARGS]>
      )[tool.name];
      if (!schema) return { ready: true, tool, args: call.arguments };
      const parsed = schema.safeParse(call.arguments);
      if (!parsed.success) {
        const problems = parsed.error.issues
          .map((i) => `${i.path.join('.') || '(arguments)'}: ${i.message}`)
          .join('; ');
        return {
          ready: false,
          outcome: outcome(
            'invalid_arguments',
            `Invalid arguments for ${tool.name}: ${problems}. Call it again with corrected arguments, or ask the user for what is missing.`,
          ),
        };
      }
      return { ready: true, tool, args: parsed.data };
    },

    async run(tool, args, ctx) {
      const server = servers.get(tool.server);
      if (!server) return outcome('unavailable', `Tool ${tool.name} is not available right now.`);

      const timeout = AbortSignal.timeout(deps.timeoutMs);
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
      const sent = tool.takesIdempotencyKey
        ? { ...args, [IDEMPOTENCY_KEY_ARG]: ctx.idempotencyKey ?? randomUUID() }
        : args;
      try {
        const result = await connector.callTool(
          server.config,
          { name: tool.remoteName, arguments: sent },
          { userEmail: ctx.userEmail, signal, timeoutMs: deps.timeoutMs },
        );
        const text = textOf(result.content);
        return outcome(result.isError ? 'tool_error' : undefined, text);
      } catch (err) {
        if (timeout.aborted) {
          logger.warn({ tool: tool.name, timeoutMs: deps.timeoutMs }, 'tool call timed out');
          const note =
            tool.kind === 'write'
              ? ' The action may or may not have been carried out; do not assume it failed.'
              : '';
          return outcome(
            'timeout',
            `Tool ${tool.name} timed out after ${deps.timeoutMs} ms.${note}`,
          );
        }
        // Raw error text (hosts, ports) stays in the log; the model gets a plain sentence.
        logger.error({ err, tool: tool.name }, 'tool call failed');
        return outcome('unavailable', `Tool ${tool.name} is not available right now.`);
      }
    },

    summarizeArgs,

    status(): ServerStatus[] {
      return [...servers.values()].map((s) => ({
        name: s.config.name,
        ok: s.ok,
        toolCount: s.tools.length,
      }));
    },

    pending,
  };
}
