import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { RunTrigger, WorkflowRevision } from '@pocket-agent/protocol';
import { z } from 'zod';
import { cronTimesBetween, nextCronTime } from './cron.js';
import type { RunResult, WorkflowRunner } from './runner.js';
import type { WorkflowStore } from './store.js';

/**
 * Fires scheduled runs from the PC's own clock (plan §7). Triggers are local state created by an
 * approved revision; the cloud never sends or replays them. A trigger missed while the PC was off
 * or asleep is handled only by the revision's `catchUp` (skip | once).
 */

/** A due time older than this when noticed counts as missed (PC asleep/off), not just late. */
export const MISSED_AFTER_MS = 2 * 60_000;
export const TICK_MS = 30_000;

const WfState = z.object({
  lastCheckedAt: z.string(),
  lastFiredAt: z.string().optional(),
  /** Bound to the active revision: a new approval starts a fresh schedule. */
  rev: z.number().int(),
  queued: z.boolean().optional(),
  retry: z.object({ at: z.string(), attempt: z.number().int(), ofRunId: z.string() }).optional(),
});
type WfState = z.infer<typeof WfState>;
const StateFile = z.record(z.string(), WfState);

export class WorkflowScheduler {
  private timer: NodeJS.Timeout | null = null;
  private ticking: Promise<void> | null = null;
  private readonly running = new Map<string, Promise<RunResult>>();
  private readonly file: string;

  constructor(
    private readonly opts: {
      home: string;
      store: WorkflowStore;
      runner: WorkflowRunner;
      log: (level: 'info' | 'warn', msg: string) => void;
      now?: () => Date;
      /** Whether scheduled runs are on (PC opt-in); checked every tick. */
      enabled: () => Promise<boolean>;
    },
  ) {
    this.file = path.join(opts.home, 'workflows', 'scheduler-state.json');
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date();
  }

  async start(): Promise<void> {
    const n = await this.opts.runner.recoverInterrupted();
    if (n) this.opts.log('warn', `${n} workflow run(s) were interrupted by a restart and marked failed`);
    await this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.ticking;
  }

  private async load(): Promise<Record<string, WfState>> {
    const raw = await readFile(this.file, 'utf8').catch(() => null);
    if (!raw) return {};
    const parsed = StateFile.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : {};
  }
  private async save(s: Record<string, WfState>): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(s, null, 2), 'utf8');
  }

  /** One pass over all workflows; serialized so a slow pass never overlaps the next. */
  tick(): Promise<void> {
    // Passes run one after another; a tick asked for during a pass gets its own pass afterwards
    // (with the clock as it is then).
    const next = (this.ticking ?? Promise.resolve())
      .then(() => this.pass())
      .catch((err: Error) => this.opts.log('warn', `scheduler: ${err.message}`));
    const mine = next.finally(() => {
      if (this.ticking === mine) this.ticking = null;
    });
    this.ticking = mine;
    return mine;
  }

  /** Every read-modify-write of the state file goes through here (no lost updates). */
  private stateLock: Promise<unknown> = Promise.resolve();
  private withState<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.stateLock.then(fn, fn);
    this.stateLock = next.catch(() => undefined);
    return next;
  }

  private pass(): Promise<void> {
    return this.withState(() => this.passLocked());
  }

  private async passLocked(): Promise<void> {
    const state = await this.load();
    const now = this.now();
    const on = await this.opts.enabled();
    for (const meta of await this.opts.store.listMeta()) {
      const id = meta.workflowId;
      if (!meta.enabled || meta.activeRev === null) {
        delete state[id];
        await this.setNext(id, null, meta.nextRunAt ?? null);
        continue;
      }
      let rev: WorkflowRevision | undefined;
      try {
        rev = await this.opts.store.revision(id, meta.activeRev);
      } catch {
        rev = undefined; // tampered: the runner refuses it and disables the workflow
      }
      let s = state[id];
      if (!s || s.rev !== meta.activeRev) {
        s = { lastCheckedAt: now.toISOString(), rev: meta.activeRev };
        state[id] = s;
      }
      const trigger = rev?.definition.trigger;
      const last = new Date(s.lastCheckedAt);
      // Retry first (it belongs to an earlier run of this revision).
      if (s.retry && new Date(s.retry.at) <= now && on) {
        const r = s.retry;
        delete s.retry;
        this.fire(id, { kind: 'retry', ofRunId: r.ofRunId, attempt: r.attempt }, rev);
      }
      if (trigger && trigger.kind !== 'manual') {
        let due: Date[] = [];
        if (trigger.kind === 'cron') due = cronTimesBetween(trigger.expr, trigger.tz, last, now, 10_000);
        else {
          const from = s.lastFiredAt ? new Date(s.lastFiredAt) : last;
          const every = trigger.everyMin * 60_000;
          for (let t = from.getTime() + every; t <= now.getTime() && due.length < 10_000; t += every)
            due.push(new Date(t));
        }
        if (due.length) {
          const latest = due.at(-1)!;
          const missed = now.getTime() - latest.getTime() > MISSED_AFTER_MS;
          s.lastFiredAt = latest.toISOString();
          if (!on) this.opts.log('info', `workflow ${id}: due, but scheduled runs are off on this PC`);
          else if (missed && rev?.definition.catchUp !== 'once')
            this.opts.log(
              'info',
              `workflow ${id}: ${due.length} run(s) missed while the PC was off; skipped`,
            );
          else if (this.running.has(id)) {
            if (rev?.definition.overlap === 'queue-one') s.queued = true;
            else this.opts.log('info', `workflow ${id}: still running; this run is skipped`);
          } else
            this.fire(id, { kind: 'schedule', scheduledFor: latest.toISOString(), catchUp: missed }, rev);
        }
      }
      if (s.queued && !this.running.has(id) && on) {
        s.queued = false;
        this.fire(id, { kind: 'schedule', scheduledFor: now.toISOString(), catchUp: false }, rev);
      }
      s.lastCheckedAt = now.toISOString();
      await this.setNext(id, this.nextAfter(rev, s, now), meta.nextRunAt ?? null);
    }
    await this.save(state);
  }

  private nextAfter(rev: WorkflowRevision | undefined, s: WfState, now: Date): string | null {
    const t = rev?.definition.trigger;
    if (!t || t.kind === 'manual') return null;
    if (t.kind === 'cron') return nextCronTime(t.expr, t.tz, now)?.toISOString() ?? null;
    const from = s.lastFiredAt ? new Date(s.lastFiredAt) : new Date(s.lastCheckedAt);
    return new Date(Math.max(from.getTime() + t.everyMin * 60_000, now.getTime())).toISOString();
  }

  private async setNext(id: string, next: string | null, current: string | null): Promise<void> {
    if (next !== current) await this.opts.store.updateMeta(id, { nextRunAt: next });
  }

  private fire(id: string, trigger: RunTrigger, rev: WorkflowRevision | undefined): void {
    const p = this.opts.runner.run(id, trigger);
    this.running.set(id, p);
    void p
      .then(async (result) => {
        const def = rev?.definition;
        const attempt = trigger.kind === 'retry' ? trigger.attempt : 0;
        if (def && result.retryable && attempt < def.retry.maxAttempts) {
          await this.withState(async () => {
            const state = await this.load();
            const s = state[id];
            if (!s) return;
            s.retry = {
              at: new Date(this.now().getTime() + def.retry.backoffMin * 60_000).toISOString(),
              attempt: attempt + 1,
              ofRunId: trigger.kind === 'retry' ? trigger.ofRunId : result.runId,
            };
            await this.save(state);
          });
        }
      })
      .catch((err: Error) => this.opts.log('warn', `workflow ${id}: run failed to start: ${err.message}`))
      .finally(() => {
        this.running.delete(id);
        void this.tick();
      });
  }

  /** Run now (from the phone). Refused while a run is active and overlap is `skip`. */
  async runNow(
    id: string,
    commandId?: string,
  ): Promise<{ ok: true; runId?: string } | { ok: false; error: string }> {
    if (this.running.has(id)) return { ok: false, error: 'already_running' };
    const meta = await this.opts.store.meta(id);
    if (!meta || meta.deleted) return { ok: false, error: 'not_found' };
    if (meta.activeRev === null) return { ok: false, error: 'not_approved' };
    if (!(await this.opts.enabled())) return { ok: false, error: 'workflows_disabled' };
    const p = this.opts.runner.run(id, { kind: 'manual', ...(commandId ? { commandId } : {}) });
    this.running.set(id, p);
    void p.finally(() => this.running.delete(id)).catch(() => undefined);
    return { ok: true };
  }

  /** Waits for every active run (tests). */
  async idle(): Promise<void> {
    while (this.running.size) await Promise.allSettled([...this.running.values()]);
  }
}
