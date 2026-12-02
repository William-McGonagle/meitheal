import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**'],
    // Most suites start real runners, real child processes and real SQLite files; under the
    // parallel `pnpm gate` load the 5 s / 10 s defaults produce false timeouts.
    // CI runners are slower and share CPU with the full monorepo gate; give real-process suites room.
    testTimeout: process.env.CI ? 180_000 : 60_000,
    hookTimeout: process.env.CI ? 180_000 : 120_000,
    // Each file may own a runner, child processes and SQLite files; cap concurrency so the suite
    // is not starved on busy machines.
    maxWorkers: process.env.CI ? 2 : 4,
  },
});
