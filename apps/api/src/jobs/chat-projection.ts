import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { fromRawNumber, rawDate, rawLong } from '../db/raw.js';
import { Prisma } from '../generated/prisma/client.js';
import { projectChat } from '../sessions/chat-projection.js';
import { projectedTails } from '../sessions/chat-projection-cache.js';
import { readProjection, writeProjection } from '../sessions/chat-projection-store.js';
import { extendReplayWindow, readChatReplayWindow } from '../sessions/chat-replay-window.js';

/** Replays start at least this far apart, so a burst of events shares one. */
const INTERVAL_MS = 2_000;
/** How long a job woken for one chat waits for more of its events before it starts. */
const SETTLE_MS = 1_000;
/**
 * New events of a chat that was built before wait this long for the job, all of them sharing one
 * replay. Reading the chat brings it up to date at once (routes/chat-history.ts), so this only
 * bounds how much there is left to do then. The job also looks this often without being woken, for
 * what another instance left behind.
 */
export const DEFER_MS = 10 * 60_000;
const JOBS_PER_TICK = 4;

const wakers = new WeakMap<object, Set<(sessionId?: string) => void>>();
/** Per instance: settled once its first catch-up pass (every chat left waiting at start) is done. */
const caughtUp = new WeakMap<object, Promise<void>>();

/**
 * Settles once this instance's job has finished its catch-up pass: after a start it first builds
 * every chat left waiting (another instance's work), and only then do unread chats wait
 * (DEFER_MS). Settled at once when the job is off. For tests that check the waiting.
 */
export function chatProjectionCaughtUp(prisma: AppContext['prisma']): Promise<void> {
  return caughtUp.get(prisma) ?? Promise.resolve();
}

/**
 * Tells this instance's job there is work: soon for the chat named, else within DEFER_MS. Call it
 * after the transaction that queued it committed.
 */
export function wakeChatProjection(prisma: AppContext['prisma'], sessionId?: string): void {
  for (const wake of wakers.get(prisma) ?? []) wake(sessionId);
}

/**
 * Called from the transaction that writes the source events (`count` of them). Returns the newest
 * one's place in the chat, and whether the chat was ever built.
 */
export async function enqueueChatProjection(
  tx: Prisma.TransactionClient,
  sessionId: string,
  fullReplay = true,
  count = 1,
): Promise<{ revision: bigint; ready: boolean }> {
  // One command; Prisma's upsert takes three (find, update, read back), on every event of a chat.
  const found = (await tx.$runCommandRaw({
    findAndModify: 'chat_projection_work',
    query: { _id: sessionId },
    update: { $inc: { revision: count }, $set: { pending: true, ...(fullReplay ? { fullReplay } : {}) } },
    fields: { revision: 1, timelineReady: 1 },
    new: true,
  })) as { value?: { revision: unknown; timelineReady?: boolean } | null };
  if (found.value)
    return { revision: BigInt(fromRawNumber(found.value.revision)), ready: !!found.value.timelineReady };
  const { revision, timelineReady } = await tx.chatProjectionWork.upsert({
    where: { sessionId },
    create: { sessionId, revision: count },
    update: { revision: { increment: count }, pending: true, ...(fullReplay ? { fullReplay } : {}) },
    select: { revision: true, timelineReady: true },
  });
  return { revision, ready: timelineReady };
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
    const tails = projectedTails(prisma);
    const tail = options.incremental ? tails.get(work) : undefined;
    const extended = tail && (await extendReplayWindow(prisma, work, tail));
    const { boundary, events, rowsRead, queuedAt } =
      extended ?? (await readChatReplayWindow(prisma, work, !!options.incremental));
    const rows = projectChat(sessionId, events);
    const writes = await prisma.$transaction(
      async (tx) => {
        // A new event, retention run, or competing worker invalidates this snapshot. Do not publish it.
        // Raw: Prisma's updateMany finds the id first, then updates by it.
        const claim = (await tx.$runCommandRaw({
          update: 'chat_projection_work',
          updates: [
            {
              q: {
                _id: sessionId,
                pending: true,
                revision: rawLong(revision),
                appliedRevision: rawLong(work.appliedRevision),
              },
              u: {
                $set: {
                  pending: false,
                  failures: 0,
                  availableAt: rawDate(now()),
                  appliedRevision: rawLong(revision),
                  fullReplay: false,
                  timelineReady: true,
                },
              },
            },
          ],
        })) as { n?: number };
        if (claim.n !== 1) return null;
        // The changes and the checkpoint commit together. If the worker dies, the previous projection
        // and the pending work both survive. Tool payloads remain in AgentEvent.
        const before = extended ? tail.rows : await readProjection(tx, sessionId, boundary);
        return 1 + (await writeProjection(tx, before, rows));
      },
      { timeout: 20_000 },
    );
    if (writes === null) return 'superseded';
    if (options.incremental) tails.set(sessionId, { appliedRevision: revision, boundary, events, rows });
    options.onMetrics?.({
      mode: boundary ? 'incremental' : 'full',
      rowsRead: rowsRead + 1,
      rowsWritten: writes,
      durationMs: performance.now() - started,
      lagMs: queuedAt ? now().getTime() - queuedAt.getTime() : null,
    });
    return 'replayed';
  } catch (error) {
    // The next try reads everything from the database.
    projectedTails(prisma).drop(sessionId);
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
  /** Chats to build soon; the others wait for `allAt`. */
  const soon = new Set<string>();
  let markCaughtUp: () => void = () => undefined;
  caughtUp.set(ctx.prisma, new Promise<void>((r) => (markCaughtUp = r)));
  let allAt = performance.now() + INTERVAL_MS;
  /** True when work may be left: it stopped at its limit, or at a failure with other chats behind it. */
  const drain = async (): Promise<boolean> => {
    for (let i = 0; i < JOBS_PER_TICK; i++) {
      const [sessionId] = soon;
      if (!sessionId && performance.now() < allAt) return false;
      try {
        const result = await replayNextChatProjection(ctx, {
          ...(sessionId ? { sessionId } : {}),
          incremental: ctx.env.CHAT_PROJECTION_INCREMENTAL_ENABLED,
          onMetrics: (metrics) => app.log.debug(metrics, 'shadow chat projection'),
          onRetryIn: (ms) => (retryAt = Math.min(retryAt, performance.now() + ms)),
        });
        // Superseded: a new event got in between, so this chat is not done.
        if (sessionId && result !== 'superseded') soon.delete(sessionId);
        else if (result === 'idle') {
          allAt = Infinity;
          markCaughtUp();
          return false;
        }
      } catch (err) {
        // It is tried again when it is due, as part of all.
        if (sessionId) soon.delete(sessionId);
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
    timer = setTimeout(run, Math.max(0, at - performance.now()));
    timer.unref();
  };
  const run = () => {
    dueAt = Infinity;
    // Still replaying: look again after it, as an event may have arrived behind it.
    if (running) return schedule(INTERVAL_MS);
    startedAt = performance.now();
    if (retryAt <= startedAt) {
      retryAt = Infinity;
      allAt = Math.min(allAt, startedAt);
    }
    running = drain().then((more) => {
      running = undefined;
      const now = performance.now();
      // Nothing left: look again in a while even if not woken.
      if (allAt === Infinity) allAt = now + DEFER_MS;
      schedule(more ? 0 : Math.min(retryAt, allAt) - now);
    });
  };

  const wake = (sessionId?: string) => {
    if (sessionId) {
      soon.add(sessionId);
      schedule(SETTLE_MS);
    } else {
      allAt = Math.min(allAt, performance.now() + DEFER_MS);
      schedule(allAt - performance.now());
    }
  };
  const set = wakers.get(ctx.prisma) ?? new Set();
  wakers.set(ctx.prisma, set.add(wake));
  schedule(INTERVAL_MS);
  app.addHook('onClose', async () => {
    markCaughtUp();
    closed = true;
    set.delete(wake);
    clearTimeout(timer);
    await running;
  });
}
