import type { ToolDef } from '../llm/index.js';

/** `read` runs at once. `write` changes something, so a human must approve it first. */
export type ToolKind = 'read' | 'write';

export interface RegisteredTool {
  /** What the model calls it: `<server>.<tool>`, e.g. `hr.apply_leave`. */
  name: string;
  server: string;
  /** The tool's own name on its server, e.g. `apply_leave`. */
  remoteName: string;
  description: string;
  kind: ToolKind;
  /** JSON Schema shown to the model. Never contains `idempotencyKey`: the model must not invent it. */
  parameters: Record<string, unknown>;
  /** The server wants an `idempotencyKey` argument; the API adds it, the model does not. */
  takesIdempotencyKey: boolean;
}

export type ToolFailure =
  | 'unknown_tool'
  | 'invalid_arguments'
  /** Not allowed: the caller's role does not permit the tool. */
  | 'forbidden'
  | 'timeout'
  | 'tool_error'
  | 'unavailable';

/** What came back from running (or refusing to run) one tool call. Never thrown: always a value. */
export interface ToolOutcome {
  /** Goes to the model as the tool result. Capped in length, with a marker when cut. */
  content: string;
  isError: boolean;
  failure?: ToolFailure;
  /** Short and safe to show the user: never the raw output (that may hold personal data). */
  summary: string;
}

export type Prepared =
  | { ready: true; tool: RegisteredTool; args: Record<string, unknown> }
  | { ready: false; outcome: ToolOutcome };

/** Where the tokens for the MCP servers come from (the identity module's token exchange). */
export interface McpTokenProvider {
  /** A token with `aud=<audience>` that acts as the user whose access token this is. */
  forUser(userToken: string, audience: string, signal?: AbortSignal): Promise<string>;
  /** A token for the API's own identity, for discovery: no user, no roles. */
  forService(audience: string, signal?: AbortSignal): Promise<string>;
}

export interface ToolRunContext {
  /**
   * The access token of the request that is making the call (the confirming request's, for an
   * approved write). It is exchanged for a token for the MCP server; it is never sent to one.
   */
  userToken: string;
  /** The HTTP request id, passed on so the MCP server's logs line up with ours. */
  requestId?: string;
  /** For write tools: makes a repeated call safe. The API uses the id of the human's approval. */
  idempotencyKey?: string;
  /**
   * `traceparent` (and `tracestate`) of the tool call's span: sent to the MCP server, whose own spans
   * (auth, policy decision, database) then join this trace.
   */
  traceHeaders?: Record<string, string>;
  /** Aborted when the user's request is cancelled. */
  signal?: AbortSignal;
}

export interface ServerStatus {
  name: string;
  ok: boolean;
  toolCount: number;
}

export interface ToolsService {
  /** Try to reach every server once (a down server is logged, not fatal) and keep retrying those. */
  start(): Promise<void>;
  /** Stop the background retries. */
  stop(): void;
  /** The tools to offer the model. Empty when no server is up. */
  definitions(): ToolDef[];
  /** Is this tool `read` or `write`? Undefined for an unknown name. Lets the router count what a user may use. */
  kindOf(name: string): ToolKind | undefined;
  /**
   * Look the tool up and check the arguments against its schema, without calling anything.
   * `canUse` says whether this user may use a tool (the role filter of `auth`); a tool they may not
   * use comes back as a `forbidden` outcome, and tools they may not use are not listed in the "no such
   * tool" message either. Without it every tool is allowed: `tools` knows no roles, `chat` supplies it.
   */
  prepare(
    call: { name: string; arguments: Record<string, unknown> },
    canUse?: (toolName: string) => boolean,
  ): Prepared;
  /** Call a prepared tool with a timeout. Failures come back as an outcome. */
  run(
    tool: RegisteredTool,
    args: Record<string, unknown>,
    ctx: ToolRunContext,
  ): Promise<ToolOutcome>;
  /** A short human-readable line for a confirmation card. */
  summarizeArgs(args: Record<string, unknown>): string;
  status(): ServerStatus[];
  /** Pending write actions waiting for a human. */
  pending: PendingActions;
}

export interface PendingSave {
  userId: string;
  conversationId: string;
  /** Namespaced tool name. */
  tool: string;
  args: Record<string, unknown>;
  /** Whatever the caller needs to resume later (the tool loop's state). Stored as JSON. */
  payload: unknown;
}

export interface PendingAction extends PendingSave {
  actionId: string;
}

export type ConsumeResult =
  | { status: 'ok'; action: PendingAction }
  /** Unknown, expired, or someone else's: deliberately not told apart. */
  | { status: 'not_found' }
  /** This action was already confirmed or rejected. */
  | { status: 'already_used' };

export interface PendingActions {
  /**
   * Which conversation an action belongs to, WITHOUT consuming it, if `userId` is who it was made
   * for and it is still pending. Lets the caller take the conversation lock before it consumes.
   */
  peek(actionId: string, userId: string): Promise<{ conversationId: string } | undefined>;
  create(action: PendingSave): Promise<{ actionId: string; expiresAt: Date }>;
  /**
   * Take an action out of the store, exactly once, if `userId` is who it was made for. Of any number
   * of concurrent calls, one gets `ok`. A call by a different user changes nothing.
   */
  consume(actionId: string, userId: string): Promise<ConsumeResult>;
}
