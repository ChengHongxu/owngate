import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/dist-test/**'],
    maxWorkers: 2,
    passWithNoTests: true,
    typecheck: {
      tsconfig: './tsconfig.test.json',
    },
    testTimeout: 30000,
  },
});
