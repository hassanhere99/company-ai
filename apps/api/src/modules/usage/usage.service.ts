import type { Db } from '../../core/db.js';
import type { Logger } from '../../core/logger.js';
import { createUsageRepo } from './usage.repo.js';
import { LlmCallEntrySchema, type LlmCallEntry, type UsageSummary } from './usage.types.js';

export interface UsageService {
  /**
   * Write one row: a model call, or a cache hit. Never throws: a failing write is logged with the
   * request id and the chat goes on (the same trade as the audit log).
   */
  record(entry: LlmCallEntry): Promise<void>;
  /** Calls, cache hit rate and tokens by model for `[from, to)`. */
  summary(window: { from: Date; to: Date }): Promise<UsageSummary>;
}

export function createUsageService({ db, logger }: { db: Db; logger: Logger }): UsageService {
  const repo = createUsageRepo(db);
  return {
    async record(entry) {
      try {
        await repo.insert(LlmCallEntrySchema.parse(entry));
      } catch (err) {
        logger.error(
          { err, requestId: entry.requestId, model: entry.model },
          'USAGE WRITE FAILED: a model call is missing from llm_calls',
        );
      }
    },

    async summary({ from, to }) {
      const body = await repo.summarise(from, to);
      return { from: from.toISOString(), to: to.toISOString(), ...body };
    },
  };
}
