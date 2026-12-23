import type { PrismaClient } from '../generated/prisma/client.js';

/**
 * Bulk deletes that apply the schema's onDelete rules themselves, in a few set-based commands.
 * MongoDB has no foreign keys, so Prisma emulates onDelete, querying the children of each deleted
 * row one row at a time: deleting 20,000 events took 38 s, and every query counts against Atlas's
 * operations-per-second limit. These follow prisma/schema.prisma exactly; keep them in step with it.
 */
type Db = Pick<PrismaClient, '$runCommandRaw'>;

async function remove(db: Db, collection: string, q: object): Promise<number> {
  const r = (await db.$runCommandRaw({ delete: collection, deletes: [{ q, limit: 0 }] })) as { n?: number };
  return r.n ?? 0;
}

/**
 * Deletes chat turns. ChatTurnEvent.turn is onDelete Cascade; ChatMessage.turn is SetNull.
 * Returns the number of rows deleted (turns and their links).
 */
export async function deleteChatTurns(db: Db, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const turnId = { $in: ids };
  await db.$runCommandRaw({
    update: 'chat_messages',
    updates: [{ q: { turnId }, u: { $set: { turnId: null } }, multi: true }],
  });
  const links = await remove(db, 'chat_turn_events', { turnId });
  return links + (await remove(db, 'chat_turns', { _id: turnId }));
}

/**
 * Deletes agent events. Everything keyed by the event's id is onDelete Cascade: ChatMessage,
 * ChatTurn (and so its links and its messages' turnId), ChatTurnEvent and ChatTimelineEntry.
 * Returns the number of events deleted.
 */
export async function deleteAgentEvents(db: Db, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const _id = { $in: ids };
  await deleteChatTurns(db, ids);
  await remove(db, 'chat_messages', { _id });
  await remove(db, 'chat_turn_events', { _id });
  await remove(db, 'chat_timeline_entries', { _id });
  return remove(db, 'agent_events', { _id });
}
