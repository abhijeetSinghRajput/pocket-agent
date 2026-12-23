// Points integration tests at a dedicated database (…/pocket_agent_test) on the local MongoDB and
// applies the schema (prisma db push) and the partial unique indexes.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { ensureIndexes } from '../src/db/indexes.js';
import { createPrisma } from '../src/infra.js';

export function testDatabaseUrl(): string {
  if (!process.env['DATABASE_URL'] && existsSync('.env')) process.loadEnvFile('.env');
  const base = process.env['DATABASE_URL'];
  if (!base) throw new Error('DATABASE_URL is required for integration tests');
  const url = new URL(base);
  // Tests write and delete freely: never against a cloud database.
  if (url.protocol !== 'mongodb:' || !['127.0.0.1', 'localhost'].includes(url.hostname))
    throw new Error('Integration tests only run against a local MongoDB (mongodb://127.0.0.1:…)');
  // TEST_DATABASE_SUFFIX lets shards run side by side, each on its own database.
  url.pathname = `/pocket_agent_test${process.env['TEST_DATABASE_SUFFIX'] ?? ''}`;
  return url.toString();
}

export default async function setup(): Promise<void> {
  const url = testDatabaseUrl();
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
