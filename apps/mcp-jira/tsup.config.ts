import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/main.ts'],
  format: ['esm'],
  target: 'node22',
  clean: true,
  // The workspace packages ship TypeScript source, so bundle them in (the production image has no tsx).
  noExternal: [
    '@company-ai/contracts',
    '@company-ai/mcp-kit',
    '@company-ai/oidc',
    '@company-ai/telemetry',
  ],
});
