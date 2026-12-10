import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'mcp-jira',
    include: ['src/**/*.test.ts'],
    globalSetup: ['./test/global-setup.ts'],
    fileParallelism: false,
  },
});
