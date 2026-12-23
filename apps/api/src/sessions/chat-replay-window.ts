import type { AppContext } from '../context.js';
import { fromRawDate, rawDate } from '../db/raw.js';
import type { ChatProjectionWork, Prisma } from '../generated/prisma/client.js';

type PrismaClient = AppContext['prisma'];
type Position = { id: string; createdAt: Date };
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

const compare = (a: Position, b: Position) =>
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

async function earliestRelatedEvent(
  prisma: PrismaClient,
  sessionId: string,
  boundary: Position,
  events: Awaited<ReturnType<typeof readSource>>,
) {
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
      const related = await earliestRelatedEvent(prisma, sessionId, boundary, events);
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
