import { WORKER_TOOL_NAMES } from '@pocket-agent/core';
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

/** The chat page shows the newest of each, however old. */
export const CONTEXT_EVENTS = [
  'agent.grants.updated',
  'agent.session.updated',
  'agent.session.started',
] as const;

/** Only for speed: small indexes over the few rows a query wants. The API works without them. */
export const PARTIAL_INDEXES = [
  {
    // GET /workers: a chat's sub-agent and workflow calls, without reading every event of the week.
    collection: 'agent_events',
    name: 'agent_events_workers_idx',
    key: { sessionId: 1, createdAt: 1 },
    when: { 'payload.toolName': { $in: [...WORKER_TOOL_NAMES] } },
  },
  {
    // GET /sessions/:id/messages: a chat's newest event of each context type, and its turns' tokens.
    collection: 'agent_events',
    name: 'agent_events_context_idx',
    key: { sessionId: 1, eventType: 1, createdAt: -1, _id: -1 },
    when: { eventType: { $in: [...CONTEXT_EVENTS, 'agent.turn.usage'] } },
  },
];

type Db = Pick<PrismaClient, '$runCommandRaw'>;

/** Creates the partial indexes. Idempotent (an identical index is left as it is); run at start-up. */
export async function ensureIndexes(prisma: Db): Promise<void> {
  for (const { collection, name, key, when } of PARTIAL_UNIQUE_INDEXES) {
    await prisma.$runCommandRaw({
      createIndexes: collection,
      indexes: [{ key, name, unique: true, partialFilterExpression: { [when]: { $type: 'string' } } }],
    });
  }
  for (const { collection, name, key, when } of PARTIAL_INDEXES) {
    await prisma
      .$runCommandRaw({
        createIndexes: collection,
        indexes: [{ key, name, partialFilterExpression: when }],
      })
      .catch((err: unknown) => console.warn(`index ${name} not created:`, (err as Error).message));
  }
}
