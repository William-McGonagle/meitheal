import { defineConfig } from 'vitest/config';
// Type-checking generated output with the TS compiler API is slow on loaded machines.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'], testTimeout: 60_000, hookTimeout: 60_000 },
});
