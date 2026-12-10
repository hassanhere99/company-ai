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
  createdAt: Date;
}

export interface NewMessage {
  role: MessageRole;
  content: string;
  interrupted?: boolean;
}
