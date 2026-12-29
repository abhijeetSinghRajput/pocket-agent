import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';

/**
 * Work that falls due at a time stored in the database (a command, approval or lease expires). The
 * job sleeps until the earliest one instead of asking the database every few seconds: whoever
 * stores a time says so with `dueAt`, and the job looks at the database when it starts, a minute
 * later (another instance may have been stopping), when something falls due, and every
 * SAFETY_MS in case an instance died with a time only it knew.
 */
export type DueKind = 'command' | 'approval' | 'draft-claim' | 'workflow-ask' | 'offline-notice';

const SAFETY_MS = 15 * 60_000;
const FIRST_MS = 5_000;
const SECOND_MS = 60_000;
/** After a failure (the database is down). */
const RETRY_MS = 15_000;
/** Passes start at least this far apart. */
const MIN_GAP_MS = 2_000;
/** A little late, so that "expires before now" holds. */
const SLACK_MS = 200;

type Nudge = (at: Date) => void;
const nudges = new WeakMap<object, Map<DueKind, Set<Nudge>>>();

/** Tells this instance's job that something of this kind falls due at `at`. */
export function dueAt(ctx: Pick<AppContext, 'prisma'>, kind: DueKind, at: Date): void {
  for (const nudge of nudges.get(ctx.prisma)?.get(kind) ?? []) nudge(at);
}

export interface DueJob {
  kind: DueKind;
  /** When the earliest one still open falls due (null: none). */
  next: () => Promise<Date | null | undefined>;
  /** Handles everything that is due. */
  run: () => Promise<unknown>;
  /** Also done on the start-up and safety passes. */
  tidy?: () => Promise<unknown>;
}

export function dueJob(app: FastifyInstance, ctx: Pick<AppContext, 'prisma' | 'now'>, job: DueJob): void {
  let timer: NodeJS.Timeout | undefined;
  /** When the timer fires, and when the last pass started (monotonic clock). */
  let wakeAt = Infinity;
  let startedAt = -Infinity;
  let safetyAt = performance.now() + FIRST_MS;
  let passes = 0;
  let closed = false;
  let running: Promise<void> | undefined;

  const wakeBy = (at: number) => {
    const t = Math.max(at, startedAt + MIN_GAP_MS);
    if (closed || t >= wakeAt) return;
    clearTimeout(timer);
    wakeAt = t;
    timer = setTimeout(fire, Math.max(0, t - performance.now()));
    timer.unref();
  };
  /** The earliest time this job was told about, until it was dealt with. */
  let toldAt = Infinity;
  const nudge: Nudge = (at) => {
    const t = performance.now() + at.getTime() - ctx.now().getTime() + SLACK_MS;
    toldAt = Math.min(toldAt, t);
    wakeBy(t);
  };

  const pass = async () => {
    const safety = startedAt >= safetyAt;
    if (safety) {
      await job.tidy?.();
      safetyAt = startedAt + (passes++ ? SAFETY_MS : SECOND_MS);
    }
    const told = toldAt;
    if (told <= startedAt) {
      await job.run();
      // Unless it was told of a new one meanwhile (which `next` then finds as well).
      if (toldAt === told) toldAt = Infinity;
    }
    let at = await job.next();
    if (at && at <= ctx.now()) {
      await job.run();
      at = await job.next();
    }
    if (at) nudge(at);
  };
  const fire = () => {
    wakeAt = Infinity;
    // Still at it: look again after it, as something may have been stored behind it.
    if (running) return wakeBy(performance.now() + MIN_GAP_MS);
    startedAt = performance.now();
    running = pass()
      .then(
        () => wakeBy(safetyAt),
        (err: unknown) => {
          app.log.warn({ err, kind: job.kind }, 'due work failed');
          wakeBy(performance.now() + RETRY_MS);
        },
      )
      .finally(() => (running = undefined));
  };

  const kinds = nudges.get(ctx.prisma) ?? new Map<DueKind, Set<Nudge>>();
  nudges.set(ctx.prisma, kinds);
  const mine = kinds.get(job.kind) ?? new Set<Nudge>();
  kinds.set(job.kind, mine.add(nudge));
  wakeBy(safetyAt);
  app.addHook('onClose', async () => {
    closed = true;
    mine.delete(nudge);
    clearTimeout(timer);
    await running;
  });
}
