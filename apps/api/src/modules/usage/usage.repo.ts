import { and, asc, eq, gte, lt, sql } from 'drizzle-orm';
import type { Db } from '../../core/db.js';
import { llmCalls } from './usage.schema.js';
import type { LlmCallEntrySchema, LlmCallRecord, ModelUsage, UsageSummary } from './usage.types.js';
import type { z } from 'zod';

/** The only file that queries `llm_calls`. */
export function createUsageRepo(db: Db) {
  return {
    async insert(entry: z.output<typeof LlmCallEntrySchema>): Promise<void> {
      await db.insert(llmCalls).values({
        requestId: entry.requestId,
        userSub: entry.userSub,
        conversationId: entry.conversationId ?? null,
        model: entry.model,
        route: entry.route ?? null,
        reason: entry.reason,
        promptTokens: entry.promptTokens,
        completionTokens: entry.completionTokens,
        latencyMs: entry.latencyMs,
        cacheResult: entry.cacheResult,
        escalated: entry.escalated,
        outcome: entry.outcome,
        traceId: entry.traceId ?? null,
      });
    },

    /** The rows of one trace, in the order they were written. */
    async listByTrace(traceId: string): Promise<LlmCallRecord[]> {
      return db
        .select({
          model: llmCalls.model,
          route: llmCalls.route,
          reason: llmCalls.reason,
          promptTokens: llmCalls.promptTokens,
          completionTokens: llmCalls.completionTokens,
          latencyMs: llmCalls.latencyMs,
          cacheResult: llmCalls.cacheResult,
          escalated: llmCalls.escalated,
          outcome: llmCalls.outcome,
        })
        .from(llmCalls)
        .where(eq(llmCalls.traceId, traceId))
        .orderBy(asc(llmCalls.createdAt));
    },

    /** Aggregates over `[from, to)`. Counting happens in SQL: the table can be large. */
    async summarise(from: Date, to: Date): Promise<Omit<UsageSummary, 'from' | 'to'>> {
      const window = and(gte(llmCalls.createdAt, from), lt(llmCalls.createdAt, to));
      const hit = sql`${llmCalls.cacheResult} in ('exact', 'semantic')`;
      const [totals] = await db
        .select({
          requests: sql<number>`count(distinct ${llmCalls.requestId})::int`,
          modelCalls: sql<number>`count(*) filter (where not (${hit}))::int`,
          exact: sql<number>`count(*) filter (where ${llmCalls.cacheResult} = 'exact')::int`,
          semantic: sql<number>`count(*) filter (where ${llmCalls.cacheResult} = 'semantic')::int`,
          // A request that missed may have several rows (an escalation): count it once.
          misses: sql<number>`count(distinct ${llmCalls.requestId}) filter (where ${llmCalls.cacheResult} = 'miss')::int`,
          escalations: sql<number>`count(*) filter (where ${llmCalls.escalated})::int`,
        })
        .from(llmCalls)
        .where(window);
      const byModel: ModelUsage[] = await db
        .select({
          model: llmCalls.model,
          calls: sql<number>`count(*)::int`,
          promptTokens: sql<number>`coalesce(sum(${llmCalls.promptTokens}), 0)::int`,
          completionTokens: sql<number>`coalesce(sum(${llmCalls.completionTokens}), 0)::int`,
        })
        .from(llmCalls)
        .where(and(window, sql`not (${hit})`))
        .groupBy(llmCalls.model)
        .orderBy(llmCalls.model);

      const t = totals ?? {
        requests: 0,
        modelCalls: 0,
        exact: 0,
        semantic: 0,
        misses: 0,
        escalations: 0,
      };
      const lookups = t.exact + t.semantic + t.misses;
      return {
        requests: t.requests,
        modelCalls: t.modelCalls,
        cache: {
          exact: t.exact,
          semantic: t.semantic,
          misses: t.misses,
          hitRate: lookups === 0 ? 0 : (t.exact + t.semantic) / lookups,
        },
        escalations: t.escalations,
        byModel,
      };
    },
  };
}
