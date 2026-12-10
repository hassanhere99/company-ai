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
 * `event: <name>` and `data: <JSON of data>`. Layer 1 emits token, done and error, layer 3 adds citation; the
 * rest are defined now so later layers add behaviour without changing the contract.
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
    /** A short summary for the client, never the raw tool output (that goes only to the model). */
    result: z.unknown(),
    isError: z.boolean().default(false),
  }),
});

/**
 * One per retrieved chunk, sent before the first token. `n` is the number the model uses to cite
 * it in its answer ("[1]").
 */
export const CitationEventSchema = z.object({
  event: z.literal('citation'),
  data: z.object({
    n: z.number().int().positive(),
    documentId: z.string(),
    chunkId: z.string(),
    title: z.string(),
    /** e.g. "Leave Policy > Sick leave" */
    headingPath: z.string(),
    /** Cosine similarity between the question and the chunk, 0 to 1. */
    score: z.number(),
  }),
});

export const DoneEventSchema = z.object({
  event: z.literal('done'),
  data: z.object({
    conversationId: z.uuid(),
    messageId: z.uuid(),
    usage: UsageSchema,
    /**
     * True when the answer was replayed from the cache (layer 7): no model was called for it. The
     * tokens and citations are the stored ones; the stream looks the same either way.
     */
    cached: z.boolean().default(false),
  }),
});

/**
 * Sent instead of running a write tool: the human must approve first. It is the LAST event of the
 * stream (no `done`). Answer with `POST /chat/confirm`. The pending action expires.
 */
export const ConfirmationRequiredEventSchema = z.object({
  event: z.literal('confirmation_required'),
  data: z.object({
    actionId: z.uuid(),
    /** Namespaced tool name, e.g. "hr.apply_leave". */
    tool: z.string(),
    /** What will be done, short enough to show on a button card. */
    argsSummary: z.string(),
    expiresAt: z.iso.datetime(),
  }),
});

/** Body of `POST /chat/confirm`. The answer is a `text/event-stream` like `POST /chat`. */
export const ConfirmRequestSchema = z.object({
  actionId: z.uuid(),
  approve: z.boolean(),
});
export type ConfirmRequest = z.infer<typeof ConfirmRequestSchema>;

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
  ConfirmationRequiredEventSchema,
  DoneEventSchema,
  ErrorEventSchema,
]);
export type SseEvent = z.infer<typeof SseEventSchema>;
export type SseEventName = SseEvent['event'];
