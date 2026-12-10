export interface SlackMessage {
  id: string;
  channel: string;
  text: string;
  authorEmail: string;
  createdAt: string;
}

export interface PostedMessage {
  message: SlackMessage;
  /** True when this key had been used before: nothing new was written. */
  replayed: boolean;
}
