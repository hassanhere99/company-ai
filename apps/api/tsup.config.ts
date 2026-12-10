import { defineConfig } from 'tsup';

export default defineConfig({
  // main.js serves; migrate.js and ingest.js are the one-shots a deploy runs (docs/DEPLOY.md).
  entry: { main: 'src/main.ts', migrate: 'src/core/migrate-cli.ts', ingest: 'src/ingest-cli.ts' },
  format: ['esm'],
  target: 'node22',
  clean: true,
  // The workspace packages ship TypeScript source, so bundle them in.
  noExternal: ['@company-ai/contracts', '@company-ai/oidc', '@company-ai/telemetry'],
});
