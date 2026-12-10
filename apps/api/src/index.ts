/**
 * What other packages may use from the API: the composition root and its config. Used by the
 * black-box tests in `integration/`; the process entry point is `main.ts`.
 */
export { createApp, createIngestApp } from './app.js';
export { loadConfig, type Config } from './core/config.js';
export { createLogger } from './core/logger.js';
export type { LLMProvider } from './modules/llm/index.js';
export { createFakeProvider, type FakeProvider, type FakeRule } from './modules/llm/index.js';
