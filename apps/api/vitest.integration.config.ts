import { defineConfig } from 'vitest/config';
import { TEST_WORKERS, testDatabaseUrl } from './test/global-setup.int.js';

// Integration tests: require the local MongoDB and Redis (`pnpm infra:up`). Each worker uses its own
// database (pocket_agent_test_w<n>, test/worker-database.int.ts), and only a local MongoDB.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    globalSetup: ['test/global-setup.int.ts'],
    setupFiles: ['test/worker-database.int.ts'],
    env: { DATABASE_URL: testDatabaseUrl(), NODE_ENV: 'test' },
    // Files run in parallel, TEST_WORKERS at a time, each worker on its own database: apps of two
    // files never share one (every app's chat-history job builds every due chat it finds).
    maxWorkers: TEST_WORKERS,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
