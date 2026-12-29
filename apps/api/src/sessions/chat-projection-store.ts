import { isDeepStrictEqual } from 'node:util';
import { rawDate, fromRawDate } from '../db/raw.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { projectChat } from './chat-projection.js';
import { atOrAfter, type Position } from './chat-replay-window.js';

export type Projection = ReturnType<typeof projectChat>;
type Tx = Prisma.TransactionClient;
type Row = Record<string, unknown>;
type Table = 'turns' | 'messages' | 'links' | 'timeline';

const WRITE_BATCH = 1_000;
const UPDATE_BATCH = 500;

/** Each projected table: its collection, and a row with every stored field (what an insert leaves out is null). */
const TABLES: Record<Table, { collection: string; id: string; defaults: Row }> = {
  turns: { collection: 'chat_turns', id: 'id', defaults: { endedAt: null, detailVersion: null } },
  messages: {
    collection: 'chat_messages',
    id: 'id',
    defaults: { turnId: null, attachments: null, isProgress: false },
  },
  links: { collection: 'chat_turn_events', id: 'eventId', defaults: {} },
  timeline: { collection: 'chat_timeline_entries', id: 'id', defaults: { eventIds: [], summary: null } },
};

const isObject = (v: unknown): v is Row =>
  !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
const raw = (v: unknown) => (v instanceof Date ? rawDate(v) : v);

/** The MongoDB update that turns the stored row into the new one, or null when they are equal. */
export function rowUpdate(before: Row, after: Row): Record<string, Row> | null {
  const $set: Row = {};
  const $unset: Row = {};
  const $push: Row = {};
  for (const key of Object.keys(after)) {
    const old = before[key];
    const now = after[key];
    if (isDeepStrictEqual(old, now)) continue;
    if (
      Array.isArray(old) &&
      Array.isArray(now) &&
      old.length &&
      now.length > old.length &&
      old.every((x, i) => isDeepStrictEqual(x, now[i]))
    ) {
      // A growing run of tool calls: only what was added.
      $push[key] = { $each: now.slice(old.length) };
    } else if (isObject(old) && isObject(now)) {
      for (const k of new Set([...Object.keys(old), ...Object.keys(now)])) {
        if (now[k] === undefined) $unset[`${key}.${k}`] = '';
        else if (!isDeepStrictEqual(old[k], now[k])) $set[`${key}.${k}`] = now[k];
      }
    } else $set[key] = raw(now);
  }
  const update = Object.fromEntries(
    Object.entries({ $set, $unset, $push }).filter(([, fields]) => Object.keys(fields).length),
  );
  return Object.keys(update).length ? update : null;
}

/** What the database holds of the chat from `boundary` on (all of it without one). */
export async function readProjection(tx: Tx, sessionId: string, boundary?: Position): Promise<Projection> {
  const from = boundary ? { OR: atOrAfter(boundary) } : {};
  const messages = await tx.chatMessage.findMany({ where: { sessionId, ...from } });
  const timeline = await tx.chatTimelineEntry.findMany({ where: { sessionId, ...from } });
  const turns = await tx.chatTurn.findMany({
    where: {
      sessionId,
      ...(boundary
        ? {
            OR: [
              { startedAt: { gt: boundary.createdAt } },
              { startedAt: boundary.createdAt, id: { gte: boundary.id } },
            ],
          }
        : {}),
    },
  });
  // Raw: Prisma sends one condition per id.
  const links = turns.length
    ? ((await tx.chatTurnEvent.findRaw({
        filter: { turnId: { $in: turns.map((turn) => turn.id) } },
      })) as unknown as Array<{ _id: string; turnId: string; createdAt: unknown }>)
    : [];
  return {
    messages,
    turns,
    timeline,
    links: links.map((l) => ({ eventId: l._id, turnId: l.turnId, createdAt: fromRawDate(l.createdAt) })),
  } as Projection;
}

/**
 * Makes the stored rows equal to `after`, writing only what differs from `before` (what is stored now):
 * new rows are inserted, gone ones deleted, and a changed one gets only its changed fields. Returns
 * the number of rows written.
 */
export async function writeProjection(tx: Tx, before: Projection, after: Projection): Promise<number> {
  let written = 0;
  const inserts = {
    turns: (data: never[]) => tx.chatTurn.createMany({ data }),
    messages: (data: never[]) => tx.chatMessage.createMany({ data }),
    links: (data: never[]) => tx.chatTurnEvent.createMany({ data }),
    timeline: (data: never[]) => tx.chatTimelineEntry.createMany({ data }),
  };
  for (const table of Object.keys(TABLES) as Table[]) {
    const { collection, id, defaults } = TABLES[table];
    const stored = new Map((before[table] as Row[]).map((row) => [row[id] as string, row]));
    const added: Row[] = [];
    const updates: Array<{ q: Row; u: Row }> = [];
    for (const row of after[table] as Row[]) {
      const old = stored.get(row[id] as string);
      if (!old) {
        added.push(row);
        continue;
      }
      stored.delete(row[id] as string);
      const u = rowUpdate({ ...defaults, ...old }, { ...defaults, ...row });
      if (u) updates.push({ q: { _id: row[id] }, u });
    }
    if (stored.size) {
      const r = (await tx.$runCommandRaw({
        delete: collection,
        deletes: [{ q: { _id: { $in: [...stored.keys()] } }, limit: 0 }],
      })) as { n?: number };
      written += r.n ?? 0;
    }
    for (let i = 0; i < updates.length; i += UPDATE_BATCH) {
      const batch = updates.slice(i, i + UPDATE_BATCH);
      const r = (await tx.$runCommandRaw({
        update: collection,
        updates: batch as unknown as Prisma.InputJsonArray,
      })) as { n?: number };
      // Every one must exist: otherwise `before` wasn't what is stored, and nothing may be committed.
      if (r.n !== batch.length) throw new ProjectionMismatch(collection);
      written += batch.length;
    }
    for (let i = 0; i < added.length; i += WRITE_BATCH)
      written += (await inserts[table](added.slice(i, i + WRITE_BATCH) as never[])).count;
  }
  return written;
}

/** The stored rows were not the ones the change was worked out from. */
export class ProjectionMismatch extends Error {
  constructor(collection: string) {
    super(`${collection} is not as last written`);
  }
}
