// Points integration tests at a dedicated database (…/pocket_agent_test) on the local MongoDB and
// applies the schema (prisma db push) and the partial unique indexes.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { ensureIndexes } from '../src/db/indexes.js';
import { createPrisma } from '../src/infra.js';

/**
 * How many test files run at once, each in its own worker with its own database. One database per
 * worker, not one for all: every app's chat-history job builds every due chat 2 s after it starts (as
 * a new API instance must, for what another left behind), so a file starting while another ran built
 * that file's chats under its test ("chat history of a chat nobody reads", 1 Jan 2027). Files in one
 * worker run one after another, each app closed before the next starts.
 */
export const TEST_WORKERS = 4;

/** The database of one worker (VITEST_POOL_ID, 1..TEST_WORKERS); without one, the shared base name. */
export function testDatabaseUrl(worker?: number): string {
  if (!process.env['DATABASE_URL'] && existsSync('.env')) process.loadEnvFile('.env');
  const base = process.env['DATABASE_URL'];
  if (!base) throw new Error('DATABASE_URL is required for integration tests');
  const url = new URL(base);
  // Tests write and delete freely: never against a cloud database.
  if (url.protocol !== 'mongodb:' || !['127.0.0.1', 'localhost'].includes(url.hostname))
    throw new Error('Integration tests only run against a local MongoDB (mongodb://127.0.0.1:…)');
  // TEST_DATABASE_SUFFIX lets shards run side by side, each on its own database.
  url.pathname = `/pocket_agent_test${process.env['TEST_DATABASE_SUFFIX'] ?? ''}${worker ? `_w${worker}` : ''}`;
  return url.toString();
}

export default async function setup(): Promise<void> {
  for (let w = 1; w <= TEST_WORKERS; w++) await prepare(testDatabaseUrl(w));
}

async function prepare(url: string): Promise<void> {
  // Start empty: every run leaves some 20,000 events behind. Only ever the local test database.
  const old = createPrisma(url);
  try {
    await old.$runCommandRaw({ dropDatabase: 1 });
  } finally {
    await old.$disconnect();
  }
  execFileSync('pnpm', ['exec', 'prisma', 'db', 'push', '--skip-generate'], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: { ...process.env, DATABASE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
  });
  const prisma = createPrisma(url);
  try {
    await ensureIndexes(prisma);
  } finally {
    await prisma.$disconnect();
  }
}
