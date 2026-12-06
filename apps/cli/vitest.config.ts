import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/dist-test/**'],
    // Process suites spawn CLI instances and initialize native crypto / SQLite.
    // Keep files serial on small runners; 5s measures contention, not correctness.
    fileParallelism: false,
    testTimeout: 15_000,
    passWithNoTests: true,
  },
});
