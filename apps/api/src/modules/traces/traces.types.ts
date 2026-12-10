import type { AuditRecord } from '../audit/index.js';
import type { ChunkDescription } from '../rag/index.js';
import type { LlmCallRecord } from '../usage/index.js';

/** Everything the system recorded about how one stored message came to be. */
export interface MessageTrace {
  messageId: string;
  conversationId: string;
  role: string;
  createdAt: string;
  /** The model that wrote it and the router's tier (null for a user message or a refusal no model wrote). */
  model: string | null;
  route: string | null;
  /** The exact prompt: version and sha256 of the template plus the guardrails text. */
  prompt: { version: string | null; hash: string | null };
  /** True when the text was replayed from the cache instead of written by a model. */
  cached: boolean;
  /** The cache result of the request (`miss`, `exact`, `semantic`, `skipped`), from `llm_calls`. */
  cacheResult: string | null;
  interrupted: boolean;
  /** The chunks the model was shown, in citation order (`[1]` first). */
  citations: ({ n: number } & ChunkDescription)[];
  /** Ids of chunks that were cited but no longer exist (the document was re-ingested). */
  missingChunkIds: string[];
  /** Tool calls made while serving the request, with the decision the audit log has for each. */
  toolCalls: { id: string; name: string; decision: string | null }[];
  /** Model calls of the request (an escalation shows as a second row). */
  llmCalls: LlmCallRecord[];
  /** Guardrail and tool decisions of the request. Arguments are the redacted ones from the audit log. */
  audit: Pick<AuditRecord, 'at' | 'tool' | 'decision' | 'decidedBy' | 'reason' | 'args'>[];
  traceId: string | null;
  /** Where the spans are; null when the message was stored without a trace id. */
  jaegerUrl: string | null;
}
