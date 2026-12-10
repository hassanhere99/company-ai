import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { name: 'oidc', include: ['src/**/*.test.ts'] } });
