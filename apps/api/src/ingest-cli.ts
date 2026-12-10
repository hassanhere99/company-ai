import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { createIngestApp } from './app.js';
import { ConfigError, loadConfig } from './core/config.js';

/**
 * `pnpm rag:ingest <dir> [--prune]`: read the markdown files in <dir> into the knowledge base.
 * Process entry like main.ts: it only reads arguments, calls the service and prints the result.
 */
const USAGE = 'Usage: pnpm rag:ingest <dir> [--prune] [--force]';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    prune: { type: 'boolean', default: false },
    force: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h' },
  },
});
const [dir] = positionals;
if (values.help || !dir || positionals.length > 1) {
  console.error(
    `${USAGE}\n  --prune  also delete documents whose file is no longer in <dir>\n  --force  re-embed and re-scan every document, even unchanged ones`,
  );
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
  const s = await app.rag.ingest(resolve(dir), {
    prune: values.prune,
    force: values.force,
  });
  console.log(
    `added ${s.added}, updated ${s.updated}, unchanged ${s.unchanged}, pruned ${s.pruned}, chunks written ${s.chunks}`,
  );
  if (s.quarantined > 0) {
    console.warn(
      `QUARANTINED ${s.quarantined} chunk(s): stored but never retrieved, please review them:`,
    );
    for (const q of s.quarantinedChunks) {
      console.warn(`  ${q.sourcePath} #${q.ord} (${q.headingPath}): ${q.reason}`);
    }
  }
  for (const f of s.failed) console.error(`FAILED ${f.sourcePath}: ${f.reason}`);
  if (s.failed.length > 0) exitCode = 1;
} catch (err) {
  console.error(`ingest failed: ${err instanceof Error ? err.message : String(err)}`);
  exitCode = 1;
} finally {
  await app.close();
}
process.exit(exitCode);
