import { defineConfig, devices } from '@playwright/test';
import path from 'node:path';

/**
 * Workflow scheduler E2E on its own ports (another dev server may hold 3000 on this machine):
 * the real API on 4000 and a production web build on 3100 (run `pnpm build` first).
 *
 *   npx playwright test -c e2e/workflows.config.ts
 */
const WEB = 'http://localhost:3100';

export default defineConfig({
  testDir: '.',
  testMatch: /workflows\.spec\.ts/,
  workers: 1,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: { baseURL: WEB, trace: 'retain-on-failure' },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
  ],
  webServer: [
    {
      command: 'pnpm --filter @pocket-agent/api start:dev',
      url: 'http://localhost:4000/health/live',
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        RATE_LIMIT_SCALE: '50',
        LOG_LEVEL: 'warn',
        WEB_ORIGINS: 'http://localhost:3000,http://localhost:3100,http://localhost:8081',
      },
    },
    {
      command: 'pnpm exec next start --port 3100',
      cwd: path.resolve(import.meta.dirname, '..'),
      url: WEB,
      reuseExistingServer: false,
      timeout: 300_000,
    },
  ],
});
