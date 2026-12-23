import type { PrismaClient } from '../generated/prisma/client.js';

/**
 * Indexes `prisma db push` cannot create. Postgres let several rows hold NULL in a unique column;
 * a MongoDB unique index treats null (and a missing field) as one value, so these are partial
 * unique indexes: unique only among documents where the field is a string.
 */
export const PARTIAL_UNIQUE_INDEXES = [
  { collection: 'users', name: 'users_googleUid_key', key: { googleUid: 1 }, when: 'googleUid' },
  {
    collection: 'devices',
    name: 'devices_pendingSecretHash_key',
    key: { pendingSecretHash: 1 },
    when: 'pendingSecretHash',
  },
  {
    collection: 'notifications',
    name: 'notifications_userId_dedupeKey_key',
    key: { userId: 1, dedupeKey: 1 },
    when: 'dedupeKey',
  },
] as const;

type Db = Pick<PrismaClient, '$runCommandRaw'>;

/** Creates the partial unique indexes. Idempotent (an identical index is left as it is); run at start-up. */
export async function ensureIndexes(prisma: Db): Promise<void> {
  for (const { collection, name, key, when } of PARTIAL_UNIQUE_INDEXES) {
    await prisma.$runCommandRaw({
      createIndexes: collection,
      indexes: [{ key, name, unique: true, partialFilterExpression: { [when]: { $type: 'string' } } }],
    });
  }
}
