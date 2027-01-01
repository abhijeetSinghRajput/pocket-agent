import { defineConfig } from 'vitest/config';
import { testDatabaseUrl } from './test/global-setup.int.js';

// Integration tests: require the local MongoDB and Redis (`pnpm infra:up`). They use their own
// database (pocket_agent_test), and refuse anything but a local MongoDB.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    globalSetup: ['test/global-setup.int.ts'],
    env: { DATABASE_URL: testDatabaseUrl(), NODE_ENV: 'test' },
    testTimeout: 20_000,
    // One file at a time: every file's app shares the one test database, and each app's chat-history
    // job builds every due chat 2 s after it starts (as a new API instance must, for what another left
    // behind). A file starting meanwhile built another file's chat under its test that nothing builds
    // it unread ("chat history of a chat nobody reads", 1 Jan 2027: failed in both parallel full runs,
    // passed 3/3 alone and in a sequential full run). Tests inside a file still run their concurrency.
    fileParallelism: false,
    hookTimeout: 30_000,
  },
});
