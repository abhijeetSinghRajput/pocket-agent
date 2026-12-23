import type { PrismaClient } from '../generated/prisma/client.js';

/**
 * Lookups that avoid relation filters. On MongoDB, Prisma turns `where: { session: { device: { userId } } }`
 * into a $lookup over the WHOLE collection and filters afterwards (tens of seconds on 100,000
 * events), even when the id is given. So: find the owner's ids first, then filter on an indexed column.
 * Don't put relations inside a `where` in this codebase.
 */
export async function deviceIdsOf(
  db: Pick<PrismaClient, 'device'>,
  userId: string,
  only: { revokedAt?: null } = {},
): Promise<string[]> {
  const rows = await db.device.findMany({ where: { userId, ...only }, select: { id: true } });
  return rows.map(({ id }) => id);
}

/** Filter for the sessions (or events) on a user's PCs. */
export async function onDevicesOf(db: Pick<PrismaClient, 'device'>, userId: string) {
  return { deviceId: { in: await deviceIdsOf(db, userId) } };
}

const CHUNK = 200;

/**
 * Runs a find by ids in chunks. Prisma sends `in` as one $or branch per id, and MongoDB's cost for
 * that grows with the square of the list (5,000 ids took 10 s). Results are in no particular order.
 */
export async function findInChunks<T>(
  ids: readonly string[],
  find: (chunk: string[]) => Promise<T[]>,
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) out.push(...(await find(ids.slice(i, i + CHUNK))));
  return out;
}

type Position = { id: string; createdAt: Date };
/** Oldest first, by (createdAt, id). */
export const byPosition = (a: Position, b: Position) =>
  a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
