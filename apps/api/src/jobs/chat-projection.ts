import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { deleteChatTurns } from '../db/cascade.js';
import { Prisma } from '../generated/prisma/client.js';
import { projectChat } from '../sessions/chat-projection.js';
import { atOrAfter, readChatReplayWindow } from '../sessions/chat-replay-window.js';

const INTERVAL_MS = 2_000;
const JOBS_PER_TICK = 4;
const WRITE_BATCH = 1_000;

/** Called from the same transaction that writes the source event. Multiple events coalesce into one replay. */
export async function enqueueChatProjection(
  tx: Prisma.TransactionClient,
  sessionId: string,
  fullReplay = true,
) {
  const { revision } = await tx.chatProjectionWork.upsert({
    where: { sessionId },
    create: { sessionId },
    update: { revision: { increment: 1 }, pending: true, ...(fullReplay ? { fullReplay } : {}) },
    select: { revision: true },
  });
  return revision;
}

async function writeBatches<T>(rows: readonly T[], write: (batch: T[]) => Promise<{ count: number }>) {
  let count = 0;
  for (let offset = 0; offset < rows.length; offset += WRITE_BATCH) {
    count += (await write(rows.slice(offset, offset + WRITE_BATCH))).count;
  }
  return count;
}

export type ChatReplayMetrics = {
  mode: 'full' | 'incremental';
  rowsRead: number;
  rowsWritten: number;
  durationMs: number;
  lagMs: number | null;
};

export async function replayNextChatProjection(
  { prisma, now }: Pick<AppContext, 'prisma' | 'now'>,
  options: {
    incremental?: boolean;
    sessionId?: string;
    onMetrics?: (metrics: ChatReplayMetrics) => void;
  } = {},
) {
  const started = performance.now();
  const work = await prisma.chatProjectionWork.findFirst({
    where: {
      pending: true,
      availableAt: { lte: now() },
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    },
    orderBy: [{ availableAt: 'asc' }, { sessionId: 'asc' }],
  });
  if (!work) return 'idle';

  const { sessionId, revision } = work;
  const current = { sessionId, revision, pending: true };
  try {
    const { boundary, events, rowsRead, queuedAt } = await readChatReplayWindow(
      prisma,
      work,
      !!options.incremental,
    );
    const { messages, turns, links, timeline } = projectChat(sessionId, events);
    const writes = await prisma.$transaction(
      async (tx) => {
        // A new event, retention run, or competing worker invalidates this snapshot. Do not publish it.
        const claim = await tx.chatProjectionWork.updateMany({
          where: current,
          data: {
            pending: false,
            failures: 0,
            availableAt: now(),
            appliedRevision: revision,
            fullReplay: false,
            timelineReady: true,
          },
        });
        if (!claim.count) return null;

        // Replacement and checkpoint commit together. If the worker dies, the previous projection and
        // the pending work both survive. Tool payloads remain in AgentEvent.
        const turnScope: Prisma.ChatTurnWhereInput = {
          sessionId,
          ...(boundary
            ? {
                OR: [
                  { startedAt: { gt: boundary.createdAt } },
                  {
                    startedAt: boundary.createdAt,
                    id: { gte: boundary.id },
                  },
                ],
              }
            : {}),
        };
        const removedMessages = await tx.chatMessage.deleteMany({
          where: { sessionId, ...(boundary ? { OR: atOrAfter(boundary) } : {}) },
        });
        const removedTimeline = await tx.chatTimelineEntry.deleteMany({
          where: { sessionId, ...(boundary ? { OR: atOrAfter(boundary) } : {}) },
        });
        // Their links go with them.
        const removedTurns = await deleteChatTurns(
          tx,
          (await tx.chatTurn.findMany({ where: turnScope, select: { id: true } })).map(({ id }) => id),
        );
        return (
          claim.count +
          removedMessages.count +
          removedTurns +
          removedTimeline.count +
          (await writeBatches(turns, (data) => tx.chatTurn.createMany({ data }))) +
          (await writeBatches(messages, (data) => tx.chatMessage.createMany({ data }))) +
          (await writeBatches(links, (data) => tx.chatTurnEvent.createMany({ data }))) +
          (await writeBatches(timeline, (data) => tx.chatTimelineEntry.createMany({ data })))
        );
      },
      { timeout: 20_000 },
    );
    if (writes === null) return 'superseded';
    options.onMetrics?.({
      mode: boundary ? 'incremental' : 'full',
      rowsRead: rowsRead + 1,
      rowsWritten: writes,
      durationMs: performance.now() - started,
      lagMs: queuedAt ? now().getTime() - queuedAt.getTime() : null,
    });
    return 'replayed';
  } catch (error) {
    const delay = Math.min(60_000, INTERVAL_MS * 2 ** Math.min(work.failures, 6));
    await prisma.chatProjectionWork.updateMany({
      where: { ...current, failures: work.failures },
      data: { failures: { increment: 1 }, availableAt: new Date(now().getTime() + delay) },
    });
    throw error;
  }
}

export async function chatProjectionJob(app: FastifyInstance, ctx: AppContext): Promise<void> {
  if (!ctx.env.CHAT_PROJECTION_SHADOW_ENABLED) return;

  let running: Promise<void> | undefined;
  const drain = async () => {
    for (let i = 0; i < JOBS_PER_TICK; i++) {
      try {
        if (
          (await replayNextChatProjection(ctx, {
            incremental: ctx.env.CHAT_PROJECTION_INCREMENTAL_ENABLED,
            onMetrics: (metrics) => app.log.debug(metrics, 'shadow chat projection'),
          })) === 'idle'
        )
          break;
      } catch (err) {
        // Prisma error text can contain message bodies or tool output.
        const code = err instanceof Prisma.PrismaClientKnownRequestError ? err.code : undefined;
        app.log.warn({ code }, 'shadow chat projection failed');
        break;
      }
    }
  };
  const timer = setInterval(() => {
    running ??= drain().finally(() => {
      running = undefined;
    });
  }, INTERVAL_MS);
  timer.unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
    await running;
  });
}
