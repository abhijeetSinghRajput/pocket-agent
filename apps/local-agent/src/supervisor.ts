import { readDesiredState, startsPaused, type DesiredState } from './desired-state.js';
import type { LockState } from './instance-lock.js';

/**
 * Keeps the agent running. Runs as its own long-lived process, started and kept alive by the OS
 * (a per-user Task Scheduler task on Windows), never as a child of the agent: whatever kills the
 * agent and everything it started (a crash, `taskkill /T`, a job object closing, a chat that ran
 * `pocket-agent stop`) leaves the supervisor running to start it again.
 *
 * It is a reconciliation loop, not a parent waiting on a child: every few seconds it compares what
 * the user wants (desired-state.json) with what is running (the agent's OS lock) and fixes the
 * difference. So it also takes over an agent it did not start (one started by hand, or by a
 * previous supervisor), and nothing is lost if the supervisor itself is restarted.
 */
export interface SupervisorDeps {
  now: () => number;
  log: (level: 'info' | 'warn' | 'error', msg: string) => void;
  /** The agent's lock: free, held (pid, version), or held by a process that doesn't answer. */
  agentLock: () => Promise<LockState>;
  /** Paired, not revoked, credentials present. */
  paired: () => boolean;
  desired: () => DesiredState;
  /** Starts `node cli.js start` detached; resolves with its pid. */
  spawnAgent: () => Promise<number>;
  /** Asks the agent to shut down cleanly (its local endpoint). */
  requestShutdown: () => Promise<boolean>;
  /** Kills a process tree (a hung or stuck agent). Only ever given an agent pid. */
  killTree: (pid: number) => Promise<void>;
  /** The agent's pid when its lock doesn't answer (agent.pid, checked to be an agent process). */
  hungAgentPid: () => Promise<number | null>;
  /** Restart ids already performed (persisted, so a supervisor restart doesn't repeat one). */
  handledRestart: { get: () => string | null; set: (id: string) => void };
  /** The supervisor's own code on disk changed (an update): exit so the OS starts the new one. */
  selfChanged?: () => boolean;
}

export interface SupervisorOptions {
  /** How long a started agent may take to take its lock. */
  startGraceMs?: number;
  /** An agent whose lock doesn't answer for this long is killed and started again. */
  hangMs?: number;
  /** A clean shutdown that takes longer than this is forced. */
  shutdownMs?: number;
  /** Running this long counts as a successful start (resets the crash backoff; default 30 s). */
  stableMs?: number;
}

export type TickResult =
  | 'idle'
  | 'running'
  | 'starting'
  | 'started'
  | 'backoff'
  | 'paused'
  | 'stopped'
  | 'not-paired'
  | 'restarting'
  | 'killed-hung'
  | 'exit';

/** Delay before the n-th quick restart in a row: 0, 2 s, 5 s, 10 s, 30 s, then every 60 s. */
export function restartDelay(failures: number): number {
  return [0, 2_000, 5_000, 10_000, 30_000][failures] ?? 60_000;
}

export class Supervisor {
  private failures = 0;
  /** When this supervisor last started the agent (0: never). */
  private spawnedAt = 0;
  /** Whether the last start's outcome (lasted or not) was already counted. */
  private counted = true;
  private heldSince = 0;
  private unresponsiveSince = 0;
  private stopping: { pid: number; deadline: number; restartId: string } | null = null;
  private readonly startGraceMs: number;
  private readonly hangMs: number;
  private readonly shutdownMs: number;
  private readonly stableMs: number;

  constructor(
    private readonly deps: SupervisorDeps,
    opts: SupervisorOptions = {},
  ) {
    this.startGraceMs = opts.startGraceMs ?? 15_000;
    this.hangMs = opts.hangMs ?? 60_000;
    this.shutdownMs = opts.shutdownMs ?? 30_000;
    // Up this long counts as a good start: a later death is not a crash loop (it was killed, or
    // crashed after working), so it is restarted at once.
    this.stableMs = opts.stableMs ?? 30_000;
  }

  /** Consecutive starts that didn't last (drives the backoff). */
  get crashCount(): number {
    return this.failures;
  }

  /** One reconciliation step. */
  async tick(): Promise<TickResult> {
    const { deps } = this;
    if (deps.selfChanged?.()) return 'exit';
    const now = deps.now();
    const desired = deps.desired();
    const lock = await deps.agentLock();

    if (lock.state === 'held') {
      this.unresponsiveSince = 0;
      if (!this.heldSince) this.heldSince = now;
      if (now - this.heldSince >= this.stableMs) this.failures = 0;
    } else this.heldSince = 0;

    // A restart in progress: wait for the old agent to go, force it after a while, then start.
    if (this.stopping) {
      if (lock.state === 'free') {
        deps.handledRestart.set(this.stopping.restartId);
        this.stopping = null;
        return this.start(now, 'restart');
      }
      if (now >= this.stopping.deadline) {
        deps.log('warn', `agent (PID ${this.stopping.pid}) did not stop in time; ending it`);
        await deps.killTree(this.stopping.pid);
        this.stopping.deadline = now + 10_000;
      }
      return 'restarting';
    }

    if (desired.state === 'stopped') return 'stopped';
    if (!deps.paired()) return 'not-paired';
    if (startsPaused(desired, now)) return 'paused';

    const restart = desired.restart;
    if (restart && restart.id !== deps.handledRestart.get()) {
      if (lock.state === 'held') {
        deps.log('info', `restart requested: stopping the agent (PID ${lock.info.pid})`);
        this.stopping = { pid: lock.info.pid, deadline: now + this.shutdownMs, restartId: restart.id };
        if (!(await deps.requestShutdown())) await deps.killTree(lock.info.pid);
        return 'restarting';
      }
      if (lock.state === 'free') {
        deps.handledRestart.set(restart.id);
        return this.start(now, 'restart');
      }
      // Unresponsive: handled below as a hang.
    }

    if (lock.state === 'held') {
      this.counted = true; // it started fine; whether it lasts is measured by heldSince
      return 'running';
    }

    if (lock.state === 'unresponsive') {
      if (!this.unresponsiveSince) this.unresponsiveSince = now;
      if (now - this.unresponsiveSince < this.hangMs) return 'running';
      const pid = await deps.hungAgentPid();
      deps.log(
        'warn',
        `agent not responding for ${Math.round((now - this.unresponsiveSince) / 1000)}s; restarting it`,
      );
      if (pid) await deps.killTree(pid);
      this.unresponsiveSince = 0;
      if (restart) deps.handledRestart.set(restart.id);
      return 'killed-hung';
    }

    // Free: nothing holds the lock. A start just made gets time to take it.
    if (!this.counted && now - this.spawnedAt < this.startGraceMs) return 'starting';
    return this.start(now, 'not running');
  }

  private async start(now: number, why: 'restart' | 'not running'): Promise<TickResult> {
    const { deps } = this;
    // Starting again within stableMs of our previous start: that start didn't last (crash loop).
    if (why !== 'restart' && this.spawnedAt && !this.backoffPending) {
      this.failures = now - this.spawnedAt < this.stableMs ? this.failures + 1 : 0;
      this.backoffPending = true;
    }
    const delay = why === 'restart' ? 0 : restartDelay(this.failures);
    if (this.spawnedAt && now - this.spawnedAt < delay) return 'backoff';
    this.backoffPending = false;
    this.counted = false;
    this.spawnedAt = now;
    try {
      const pid = await deps.spawnAgent();
      deps.log('info', `started the agent (${why}; PID ${pid})`);
      return 'started';
    } catch (e) {
      this.counted = true;
      deps.log('error', `could not start the agent: ${(e as Error).message}`);
      return 'backoff';
    }
  }

  /** The failure for the current gap between starts was already counted. */
  private backoffPending = false;
}

export { readDesiredState };
