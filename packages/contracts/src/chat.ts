import { z } from 'zod';

/** Body of `POST /chat`. Omit `conversationId` to start a new conversation. */
export const ChatRequestSchema = z.object({
  conversationId: z.uuid().optional(),
  message: z
    .string()
    .min(1, 'message must not be empty')
    .max(4000, 'message is too long (max 4000)'),
});
export type ChatRequest = z.infer<typeof ChatRequestSchema>;

export const UsageSchema = z.object({
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
});
export type Usage = z.infer<typeof UsageSchema>;

/**
 * The server-sent events `POST /chat` can emit. On the wire each one is
 * `event: <name>` and `data: <JSON of data>`. Layer 1 emits token, done and error; the others are
 * defined now so later layers add behaviour without changing the contract.
 */
export const TokenEventSchema = z.object({
  event: z.literal('token'),
  data: z.object({ text: z.string() }),
});

export const ToolCallEventSchema = z.object({
  event: z.literal('tool_call'),
  data: z.object({
    id: z.string(),
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()),
  }),
});

export const ToolResultEventSchema = z.object({
  event: z.literal('tool_result'),
  data: z.object({
    id: z.string(),
    name: z.string(),
    result: z.unknown(),
    isError: z.boolean().default(false),
  }),
});

export const CitationEventSchema = z.object({
  event: z.literal('citation'),
  data: z.object({
    documentId: z.string(),
    title: z.string(),
    source: z.string(),
    snippet: z.string().optional(),
  }),
});

export const DoneEventSchema = z.object({
  event: z.literal('done'),
  data: z.object({
    conversationId: z.uuid(),
    messageId: z.uuid(),
    usage: UsageSchema,
  }),
});

/** `message` is always safe to show to a user: never raw provider, driver or network text. */
export const ErrorEventSchema = z.object({
  event: z.literal('error'),
  data: z.object({ code: z.string(), message: z.string() }),
});

export const SseEventSchema = z.discriminatedUnion('event', [
  TokenEventSchema,
  ToolCallEventSchema,
  ToolResultEventSchema,
  CitationEventSchema,
  DoneEventSchema,
  ErrorEventSchema,
]);
export type SseEvent = z.infer<typeof SseEventSchema>;
export type SseEventName = SseEvent['event'];
