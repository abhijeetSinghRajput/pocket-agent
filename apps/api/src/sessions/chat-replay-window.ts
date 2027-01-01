import type { AppContext } from '../context.js';
import { fromRawDate, rawDate } from '../db/raw.js';
import type { AgentEvent, ChatProjectionWork, Prisma } from '../generated/prisma/client.js';

type PrismaClient = AppContext['prisma'];
export type SourceEvent = Pick<AgentEvent, 'id' | 'eventType' | 'payload' | 'createdAt'>;
export type Position = { id: string; createdAt: Date };
const chronological = [{ createdAt: 'asc' }, { id: 'asc' }] as const;
const reverse = [{ createdAt: 'desc' }, { id: 'desc' }] as const;
const MAX_CORRELATION_KEYS = 1_000;
const MAX_REWINDS = 4;

export const atOrAfter = ({ id, createdAt }: Position) => [
  { createdAt: { gt: createdAt } },
  { createdAt, id: { gte: id } },
];
const atOrBefore = ({ id, createdAt }: Position) => [
  { createdAt: { lt: createdAt } },
  { createdAt, id: { lte: id } },
];

export const compare = (a: Position, b: Position) =>
  a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const sourceSelect = { id: true, eventType: true, payload: true, createdAt: true } as const;

async function readSource(prisma: PrismaClient, sessionId: string, boundary?: Position) {
  return prisma.agentEvent.findMany({
    where: {
      sessionId,
      ...(boundary ? { OR: atOrAfter(boundary) } : {}),
    },
    select: sourceSelect,
  });
}

/** The tool calls and permission requests these events are about. */
export function correlationKeys(events: readonly SourceEvent[]) {
  const tools = new Set<string>();
  const requests = new Set<string>();
  for (const { payload, eventType } of events) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
    if (
      eventType.startsWith('agent.tool.') &&
      typeof payload['toolUseId'] === 'string' &&
      payload['toolUseId']
    )
      tools.add(payload['toolUseId']);
    if (eventType.startsWith('agent.permission.') && typeof payload['requestId'] === 'string')
      requests.add(payload['requestId']);
  }
  return { tools, requests };
}

async function earliestRelatedEvent(
  prisma: PrismaClient,
  sessionId: string,
  boundary: Position,
  { tools, requests }: ReturnType<typeof correlationKeys>,
) {
  if (tools.size + requests.size > MAX_CORRELATION_KEYS) return { tooManyKeys: true } as const;
  const filters: Prisma.InputJsonObject[] = [];
  if (tools.size)
    filters.push({
      eventType: { $in: ['agent.tool.started', 'agent.tool.completed', 'agent.tool.failed'] },
      'payload.toolUseId': { $in: [...tools] },
    });
  if (requests.size)
    filters.push({
      eventType: { $in: ['agent.permission.requested', 'agent.permission.resolved'] },
      'payload.requestId': { $in: [...requests] },
    });
  if (!filters.length) return {};
  // The earliest related event strictly before the boundary, in (createdAt, id) order.
  const [found] = (await prisma.agentEvent.findRaw({
    filter: {
      sessionId,
      $and: [
        {
          $or: [
            { createdAt: { $lt: rawDate(boundary.createdAt) } },
            { createdAt: rawDate(boundary.createdAt), _id: { $lt: boundary.id } },
          ],
        },
        { $or: filters },
      ],
    },
    options: { sort: { createdAt: 1, _id: 1 }, limit: 1, projection: { _id: 1, createdAt: 1 } },
  })) as unknown as Array<{ _id: string; createdAt: unknown }>;
  const prior: Position | undefined = found && { id: found._id, createdAt: fromRawDate(found.createdAt) };
  return { prior };
}

/**
 * The window again with the events that arrived since it was projected, reading only those. Null when
 * one of them belongs before the window, or to something before it: then it is read from the database.
 */
export async function extendReplayWindow(
  prisma: PrismaClient,
  work: ChatProjectionWork,
  tail: { boundary: Position | undefined; events: readonly SourceEvent[] },
) {
  const { sessionId } = work;
  const { boundary } = tail;
  const added = await prisma.agentEvent.findMany({
    where: { sessionId, chatSequence: { gt: work.appliedRevision, lte: work.revision } },
    select: { ...sourceSelect, chatQueuedAt: true },
  });
  let rowsRead = added.length;
  if (boundary) {
    if (added.some((event) => compare(event, boundary) < 0)) return null;
    const known = correlationKeys(tail.events);
    const keys = correlationKeys(added);
    for (const key of known.tools) keys.tools.delete(key);
    for (const key of known.requests) keys.requests.delete(key);
    const related = await earliestRelatedEvent(prisma, sessionId, boundary, keys);
    if (related.tooManyKeys || related.prior) return null;
    rowsRead++;
  }
  const queued = added.flatMap(({ chatQueuedAt }) => (chatQueuedAt ? [chatQueuedAt.getTime()] : []));
  return {
    boundary,
    events: [...tail.events, ...added.map(({ chatQueuedAt: _queued, ...event }) => event)],
    rowsRead,
    queuedAt: queued.length ? new Date(Math.min(...queued)) : undefined,
  };
}

/** A previously projected text prompt resets both the active turn and attachment context. */
export async function readChatReplayWindow(
  prisma: PrismaClient,
  work: ChatProjectionWork,
  incremental: boolean,
) {
  let rowsRead = 0;
  const { sessionId } = work;
  const oldestQueued = await prisma.agentEvent.findFirst({
    where: { sessionId, chatSequence: { gt: work.appliedRevision, lte: work.revision } },
    orderBy: { chatSequence: 'asc' },
    select: { chatQueuedAt: true },
  });
  if (oldestQueued) rowsRead++;
  if (incremental && work.timelineReady && !work.fullReplay && work.appliedRevision > 0n) {
    let dirty: Position | null | undefined = await prisma.agentEvent.findFirst({
      where: { sessionId, chatSequence: { gt: work.appliedRevision, lte: work.revision } },
      orderBy: [...chronological],
      select: { id: true, createdAt: true },
    });
    if (dirty) rowsRead++;
    for (let attempt = 0; dirty && attempt < MAX_REWINDS; attempt++) {
      const boundary = await prisma.chatMessage.findFirst({
        where: { sessionId, role: 'user', text: { not: '' }, OR: atOrBefore(dirty) },
        orderBy: [...reverse],
        select: { id: true, createdAt: true },
      });
      if (!boundary) break;
      rowsRead++;
      const events = await readSource(prisma, sessionId, boundary);
      rowsRead += events.length;
      const related = await earliestRelatedEvent(prisma, sessionId, boundary, correlationKeys(events));
      if (related.tooManyKeys) break;
      const prior = related.prior;
      if (!prior) return { boundary, events, rowsRead, queuedAt: oldestQueued?.chatQueuedAt };
      rowsRead++;
      dirty = compare(prior, dirty) < 0 ? prior : dirty;
    }
  }
  const events = await readSource(prisma, sessionId);
  return {
    boundary: undefined,
    events,
    rowsRead: rowsRead + events.length,
    queuedAt: oldestQueued?.chatQueuedAt,
  };
}
