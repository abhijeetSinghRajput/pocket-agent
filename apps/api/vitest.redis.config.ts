import { defineConfig } from 'vitest/config';

// Tests that start, stop and restart their own Redis server (test/redis-server.ts): the bus must
// survive Redis being away. They need a redis-server (or Memurai) binary: REDIS_SERVER_BIN, or
// redis-server on PATH. Never run against a shared Redis.
export default defineConfig({
  test: {
    include: ['test/**/*.redis.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 30_000,
    // One Redis server per file, started and stopped by the tests: never in parallel.
    fileParallelism: false,
  },
});
