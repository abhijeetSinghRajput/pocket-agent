import { defineConfig } from 'vitest/config';

// Unit tests: no external services required (integration: vitest.integration.config.ts; own Redis
// server: vitest.redis.config.ts).
export default defineConfig({
  test: { include: ['test/**/*.test.ts'], exclude: ['test/**/*.int.test.ts', 'test/**/*.redis.test.ts'] },
});
