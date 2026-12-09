export type MessageRole = 'user' | 'assistant';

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
  /** Set on assistant messages: the prompt version that was in force. */
  promptVersion: string | null;
  promptHash: string | null;
  createdAt: Date;
}

export interface NewMessage {
  role: MessageRole;
  content: string;
  interrupted?: boolean;
  /** For assistant messages: which system prompt produced the answer. */
  prompt?: { version: string; hash: string };
}
