import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { deleteChatTurns } from '../db/cascade.js';
import { Prisma } from '../generated/prisma/client.js';
import { projectChat } from '../sessions/chat-projection.js';
import { atOrAfter, readChatReplayWindow } from '../sessions/chat-replay-window.js';

/** Replays start at least this far apart, so a burst of events shares one. */
const INTERVAL_MS = 2_000;
/** How long a woken job waits for more events before it starts. */
const SETTLE_MS = 1_000;
/**
 * How often the job looks without being woken. New events wake it, so this only finds what another
 * instance left behind (one that stopped between saving an event and replaying it).
 */
const SAFETY_POLL_MS = 60_000;
const JOBS_PER_TICK = 4;
const WRITE_BATCH = 1_000;

const wakers = new WeakMap<object, Set<() => void>>();

/** Tells this instance's job there is work. Call it after the transaction that queued it committed. */
export function wakeChatProjection(prisma: AppContext['prisma']): void {
  for (const wake of wakers.get(prisma) ?? []) wake();
}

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
    /** A failed replay is due again after this long. */
    onRetryIn?: (ms: number) => void;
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
    options.onRetryIn?.(delay);
    throw error;
  }
}

export async function chatProjectionJob(app: FastifyInstance, ctx: AppContext): Promise<void> {
  if (!ctx.env.CHAT_PROJECTION_SHADOW_ENABLED) return;

  /** When the next failed replay is due again. */
  let retryAt = Infinity;
  /** True when work may be left: it stopped at its limit, or at a failure with other chats behind it. */
  const drain = async (): Promise<boolean> => {
    for (let i = 0; i < JOBS_PER_TICK; i++) {
      try {
        if (
          (await replayNextChatProjection(ctx, {
            incremental: ctx.env.CHAT_PROJECTION_INCREMENTAL_ENABLED,
            onMetrics: (metrics) => app.log.debug(metrics, 'shadow chat projection'),
            onRetryIn: (ms) => (retryAt = Math.min(retryAt, performance.now() + ms)),
          })) === 'idle'
        )
          return false;
      } catch (err) {
        // Prisma error text can contain message bodies or tool output.
        const code = err instanceof Prisma.PrismaClientKnownRequestError ? err.code : undefined;
        app.log.warn({ code }, 'shadow chat projection failed');
        return true;
      }
    }
    return true;
  };

  let closed = false;
  let running: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let dueAt = Infinity;
  let startedAt = -Infinity;
  /** Runs in `ms` (sooner if already due sooner), at least INTERVAL_MS after the last start. */
  const schedule = (ms: number) => {
    const at = Math.max(performance.now() + ms, startedAt + INTERVAL_MS);
    if (closed || at >= dueAt) return;
    clearTimeout(timer);
    dueAt = at;
    timer = setTimeout(run, at - performance.now());
    timer.unref();
  };
  const run = () => {
    dueAt = Infinity;
    // Still replaying: look again after it, as an event may have arrived behind it.
    if (running) return schedule(INTERVAL_MS);
    startedAt = performance.now();
    if (retryAt <= startedAt) retryAt = Infinity;
    running = drain().then((more) => {
      running = undefined;
      schedule(more ? 0 : Math.min(retryAt - performance.now(), SAFETY_POLL_MS));
    });
  };

  const wake = () => schedule(SETTLE_MS);
  const set = wakers.get(ctx.prisma) ?? new Set();
  wakers.set(ctx.prisma, set.add(wake));
  schedule(INTERVAL_MS);
  app.addHook('onClose', async () => {
    closed = true;
    set.delete(wake);
    clearTimeout(timer);
    await running;
  });
}
