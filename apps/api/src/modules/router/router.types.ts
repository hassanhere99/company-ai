/** Which model answers. `small` is `MODEL_SMALL`, `big` is `MODEL_BIG`; chat maps the name to an id. */
export type ModelTier = 'small' | 'big';

/** Why the router chose. Stored in `llm_calls.reason`, so a bill can be explained after the fact. */
export type RouteReason =
  | 'smalltalk'
  | 'write_tool_likely'
  | 'read_tool_likely'
  | 'long_conversation'
  | 'long_message'
  | 'no_context'
  | 'no_context_tools_available'
  | 'strong_context'
  | 'many_chunks'
  | 'weak_context'
  /** A write action the human approved: the tool loop carries on, and tool turns use the big model. */
  | 'tool_turn_resumed';

export interface RouteDecision {
  model: ModelTier;
  reason: RouteReason;
}

/** Everything the router looks at. Explicit and plain, so a decision can be replayed from a log. */
export interface RouteSignals {
  /** The user's message, as typed. */
  message: string;
  /** Messages already in the conversation (user, assistant and tool), before this one. */
  historyMessages: number;
  /** What retrieval found for this user's roles, after the minimum-score filter. */
  retrieval: {
    /** Cosine score of the best chunk, 0 when nothing was found. */
    topScore: number;
    /** How many chunks passed the filter. */
    relevantChunks: number;
  };
  /** The tools this user's roles are shown (not what exists): the router never plans around tools they cannot use. */
  tools: { read: number; write: number };
}

export interface RouterConfig {
  /** A best chunk at or above this score counts as "strong context". */
  strongScore: number;
  /** More characters than this is a long message: it goes to the big model. */
  longMessageChars: number;
  /** A conversation with at least this many messages goes to the big model. */
  longConversationMessages: number;
  /** More chunks than this means the answer must be assembled from several places: big model. */
  maxChunksForSmall: number;
}
