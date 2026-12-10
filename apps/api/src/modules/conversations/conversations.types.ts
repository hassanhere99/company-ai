export type MessageRole = 'user' | 'assistant' | 'tool';

/** A tool call the model made (the same shape the LLM layer uses). */
export interface StoredToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface Conversation {
  id: string;
  userId: string;
  createdAt: Date;
}

export interface StoredMessage {
  id: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  interrupted: boolean;
  /** True on an assistant message that was replayed from the cache instead of generated. */
  cached: boolean;
  /** Set on assistant messages: the prompt version that was in force. */
  promptVersion: string | null;
  promptHash: string | null;
  /** Set on assistant messages: ids of the chunks the model was shown, in citation order. */
  contextChunkIds: string[];
  /** Set on assistant messages that asked for tools. */
  toolCalls: StoredToolCall[] | null;
  /** Set on tool messages: which call this is the result of. */
  toolCallId: string | null;
  /** Set on tool messages: the tool that produced it. */
  toolName: string | null;
  /** Set on assistant messages a model wrote: which model, and the router's tier (`small` / `big`). */
  model: string | null;
  route: string | null;
  /** The trace of the request that stored the message; null when tracing was off. */
  traceId: string | null;
  createdAt: Date;
}

export interface NewMessage {
  role: MessageRole;
  content: string;
  interrupted?: boolean;
  /** For an assistant message replayed from the cache. */
  cached?: boolean;
  /** For assistant messages: which system prompt produced the answer. */
  prompt?: { version: string; hash: string };
  /** For assistant messages: the retrieved chunks that were in the context, in citation order. */
  contextChunkIds?: string[];
  /** For an assistant message that asked for tools. */
  toolCalls?: StoredToolCall[];
  /** For a tool message: the call it answers, and the tool that produced it. */
  toolCallId?: string;
  toolName?: string;
  /** For assistant messages a model wrote: the model id and the router's tier. */
  model?: string;
  route?: string;
  /** The trace of the HTTP request (any role). */
  traceId?: string;
}

/** A stored message with the owner of its conversation: what an administrator's trace lookup needs. */
export interface MessageWithOwner extends StoredMessage {
  ownerId: string;
}
