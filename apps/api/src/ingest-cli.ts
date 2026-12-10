import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createIngestApp } from './app.js';
import { ConfigError, loadConfig } from './core/config.js';

/**
 * `pnpm rag:ingest <dir> [--prune]`: read the markdown files in <dir> into the knowledge base.
 * Process entry like main.ts: it only reads arguments, calls the service and prints the result.
 */
const USAGE = 'Usage: pnpm rag:ingest <dir> [--prune]';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { prune: { type: 'boolean', default: false }, help: { type: 'boolean', short: 'h' } },
});
const [dir] = positionals;
if (values.help || !dir || positionals.length > 1) {
  console.error(`${USAGE}\n  --prune  also delete documents whose file is no longer in <dir>`);
  process.exit(values.help ? 0 : 2);
}

let app;
try {
  app = createIngestApp(loadConfig());
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message);
    process.exit(1);
  }
  throw err;
}

let exitCode = 0;
try {
  const s = await app.rag.ingest(resolve(dir), { prune: values.prune });
  console.log(
    `added ${s.added}, updated ${s.updated}, unchanged ${s.unchanged}, pruned ${s.pruned}, chunks written ${s.chunks}`,
  );
  for (const f of s.failed) console.error(`FAILED ${f.sourcePath}: ${f.reason}`);
  if (s.failed.length > 0) exitCode = 1;
} catch (err) {
  console.error(`ingest failed: ${err instanceof Error ? err.message : String(err)}`);
  exitCode = 1;
} finally {
  await app.close();
}
process.exit(exitCode);
