import { Redis } from 'ioredis';
import { storeExplicitNulls } from './db/explicit-nulls.js';
import { retryWriteConflicts } from './db/write-conflicts.js';
import { PrismaClient } from './generated/prisma/client.js';

/** DATABASE_URL is a MongoDB connection string; the database must be a replica set (transactions). */
export function createPrisma(databaseUrl: string, onQuery?: (text: string) => void): PrismaClient {
  const client = new PrismaClient({
    datasourceUrl: databaseUrl,
    log: onQuery ? [{ emit: 'event', level: 'query' }] : [],
  });
  if (onQuery) client.$on('query', (e) => onQuery(e.query));
  return retryWriteConflicts(storeExplicitNulls(client));
}

/** The /health database probe: a round trip to the server. */
export async function pingDatabase(prisma: Pick<PrismaClient, '$runCommandRaw'>): Promise<void> {
  await prisma.$runCommandRaw({ ping: 1 });
}

const REDIS_COMMAND_TIMEOUT_MS = 3_000;

export function createRedis(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    // Fail fast instead of queueing commands forever while Redis is down;
    // /health reports it as down and the client keeps reconnecting in the background.
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    // A Redis that accepts connections and closes them, or stops answering, counts as no retry: without
    // this a command then waits for ever, and with it the PC's events behind it.
    commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
    connectTimeout: 5_000,
    lazyConnect: true,
  });
}

export type { PrismaClient, Redis };
