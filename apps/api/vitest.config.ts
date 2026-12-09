import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'api',
    include: ['src/**/*.test.ts'],
    globalSetup: ['./test/global-setup.ts'],
    // Tests share one Postgres database, so test files run one at a time.
    fileParallelism: false,
  },
});
