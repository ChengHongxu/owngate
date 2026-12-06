import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/dist-test/**'],
    maxWorkers: 2,
    testTimeout: 10_000,
    typecheck: { tsconfig: './tsconfig.test.json' },
  },
});
