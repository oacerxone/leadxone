import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: { include: ['tests/**/*.test.ts'], exclude: ['**/._*', '**/node_modules/**'], testTimeout: 20000, pool: 'forks' },
});
