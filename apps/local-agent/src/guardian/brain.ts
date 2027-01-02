/**
 * The Guardian's decisions: what it sees (a Snapshot) + what it remembers (Memory) → what to do.
 * Pure, so every rule is tested on its own, and a native Guardian can implement the same rules.
 *
 * Rules, in order (the first that applies wins):
 *  1. The user's intent comes first. Guardian turned off → it exits. Pocket Agent disconnected,
 *     uninstalled or the PC revoked → it removes its own task and exits. Stopped on purpose →
 *     it only watches. Supervision turned off → it never brings the supervisor task back.
 *  2. A recovery a previous Guardian started and didn't finish is finished first.
 *  3. The supervisor owns the agent. The Guardian only keeps the supervisor's task there and its
 *     supervisor running, through Task Scheduler, after giving the task's own 1-minute repetition
 *     time to do it. It never starts, stops or kills the agent, and never touches the supervisor's
 *     process.
 *  4. An update that was cut short (starts paused, no update running) is finished: starts resume
 *     if the installed version runs, else the verified last known good version is put back.
 *  5. Only when the agent can't run at all (its lock not held for minutes while the supervisor
 *     tries, or a crash loop) does the Guardian roll back, and only to the verified last known
 *     good version, at most once a day. A network outage or a failed sign-in never counts: the
 *     agent keeps running (and holds its lock) through both.
 */

export interface LockView {
  state: 'free' | 'held' | 'unresponsive';
  pid?: number;
  version?: string;
}

export interface PackageView {
  exists: boolean;
  version: string | null;
  fingerprint: string | null;
  /** `node cli.js --version` answered with `version` (checked only when needed). */
  runs?: boolean;
}

export interface BackupView extends PackageView {
  dir: string;
}

export interface Snapshot {
  now: number;
  intent: { supervision?: 'on' | 'off'; guardian?: 'on' | 'off' };
  desired: { state: 'running' | 'stopped'; reason?: string; pauseUntil?: string };
  paired: boolean;
  agent: LockView;
  supervisor: LockView;
  supervisorTask: { installed: boolean; status?: string };
  /** The supervisor's script is there and is a supervisor we know (the package's or our copy). */
  supervisorScriptOk: boolean;
  installed: PackageView;
  /** `.previous` (and `.previous-<time>`) folders the safe update left. */
  backups: BackupView[];
  /** An update (pocket-agent update / npm install into the prefix) is running now. */
  updateRunning: boolean;
  /** Someone holds the `update` lock (an update, or another Guardian's rollback): hands off. */
  updateLocked: boolean;
  /** A recovery journal is there (a Guardian died during a recovery). */
  recoveryPending: boolean;
}

export interface LastKnownGood {
  version: string;
  fingerprint: string;
  at: number;
}

export interface Memory {
  lkg?: LastKnownGood;
  /** The agent process holding the lock and since when (to tell "running stably"). */
  agentPid?: number;
  agentSince?: number;
  /** Agent starts seen recently (pid, first seen, last seen): a crash loop is many short ones. */
  starts: Array<{ pid: number; first: number; last: number }>;
  agentDownSince?: number;
  supervisorDownSince?: number;
  pausedSince?: number;
  lastTaskRun?: number;
  lastTaskRegister?: number;
  lastScriptRestore?: number;
  lastRollbackAt?: number;
  /** Versions rolled back from: never rolled back to, never counted as known good again. */
  bad: string[];
}

export type Action =
  | { kind: 'exit'; reason: 'guardian-off' }
  | { kind: 'remove-self'; reason: 'disconnect' | 'uninstall' | 'revoked' }
  | { kind: 'resume-recovery' }
  | { kind: 'record-lkg'; lkg: LastKnownGood }
  | { kind: 'restore-supervisor-script' }
  | { kind: 'register-supervisor-task' }
  | { kind: 'run-supervisor-task' }
  | { kind: 'resume-starts' }
  | { kind: 'check-runs' }
  | { kind: 'rollback'; to: BackupView; from: string | null; why: string };

/** What the health report says (read-only in G1). */
export type Condition =
  | 'ok'
  | 'stopped-on-purpose'
  | 'not-paired'
  | 'supervision-off'
  | 'supervisor-down'
  | 'supervisor-task-missing'
  | 'supervisor-task-disabled'
  | 'update-running'
  | 'update-interrupted'
  | 'agent-starting'
  | 'agent-down'
  | 'crash-loop'
  | 'needs-repair'
  | 'recovering'
  /** The installed runtime predates the Guardian (no recorded choices): the Guardian only reports. */
  | 'runtime-too-old';

export interface Decision {
  actions: Action[];
  condition: Condition;
  note?: string;
}

/** The first runtime that records the user's choices (intent.json) the Guardian acts on. */
export const MIN_RUNTIME = '3.17.0';

/** a < b for versions like 3.16.2 / 3.17.1-p0test (a pre-release tag counts as its release). */
export function olderThan(a: string, b: string): boolean {
  const n = (v: string) =>
    v
      .split('-')[0]!
      .split('.')
      .map((x) => Number(x) || 0);
  const [x, y] = [n(a), n(b)];
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  return false;
}

export const TIMING = {
  /** Running this long with the same process: the installed version is known good. */
  stableMs: 10 * 60_000,
  /** The task repeats every minute: the Guardian waits longer than that before it steps in. */
  supervisorGraceMs: 90_000,
  taskRunEveryMs: 5 * 60_000,
  taskRegisterEveryMs: 2 * 60_000,
  /** No agent lock this long while the supervisor tries to start it: it can't run. */
  agentDownMs: 3 * 60_000,
  crashWindowMs: 10 * 60_000,
  crashStarts: 4,
  /** A start that lived at least this long wasn't a crash at start. */
  crashLivedMs: 60_000,
  /** Paused with no update process this long: the update was cut short. */
  interruptedMs: 2 * 60_000,
  rollbackEveryMs: 24 * 60 * 60_000,
};

const GONE_FOR_GOOD = new Set(['disconnect', 'uninstall', 'revoked']);

/** Updates memory from what is seen now (the parts that don't depend on any decision). */
export function observe(mem: Memory, s: Snapshot, t = TIMING): Memory {
  const m: Memory = { ...mem, starts: [...mem.starts], bad: [...mem.bad] };
  if (s.agent.state === 'held' && s.agent.pid) {
    if (m.agentPid !== s.agent.pid) {
      m.agentPid = s.agent.pid;
      m.agentSince = s.now;
    }
    const known = m.starts.find((x) => x.pid === s.agent.pid);
    if (known) known.last = s.now;
    else m.starts.push({ pid: s.agent.pid, first: s.now, last: s.now });
    delete m.agentDownSince;
  } else if (s.agent.state === 'free') {
    delete m.agentPid;
    delete m.agentSince;
    m.agentDownSince ??= s.now;
  }
  m.starts = m.starts.filter((x) => s.now - x.last < t.crashWindowMs);
  // Time paused for an update, or while one holds the update lock, is not "the agent is down": the
  // count starts again after it (else a fresh install could be rolled back the moment it starts).
  const paused = !!s.desired.pauseUntil && Date.parse(s.desired.pauseUntil) > s.now;
  if (paused || s.updateLocked) {
    delete m.agentDownSince;
    m.starts = [];
  }
  if (s.supervisor.state === 'free') m.supervisorDownSince ??= s.now;
  else delete m.supervisorDownSince;
  if (s.desired.pauseUntil && Date.parse(s.desired.pauseUntil) > s.now) m.pausedSince ??= s.now;
  else delete m.pausedSince;
  return m;
}

/** The backup that is exactly the last known good install (same version and fingerprint). */
export function verifiedBackup(s: Snapshot, m: Memory): BackupView | undefined {
  const lkg = m.lkg;
  if (!lkg) return undefined;
  return s.backups.find((b) => b.exists && b.version === lkg.version && b.fingerprint === lkg.fingerprint);
}

export function decide(m: Memory, s: Snapshot, t = TIMING): Decision {
  // 1. Intent.
  if (s.intent.guardian !== 'on')
    return { actions: [{ kind: 'exit', reason: 'guardian-off' }], condition: 'ok' };
  if (s.desired.state === 'stopped' && s.desired.reason && GONE_FOR_GOOD.has(s.desired.reason))
    return {
      actions: [{ kind: 'remove-self', reason: s.desired.reason as 'disconnect' | 'uninstall' | 'revoked' }],
      condition: 'stopped-on-purpose',
    };
  // 2. An unfinished recovery.
  if (s.updateLocked) return { actions: [], condition: 'update-running' };
  if (s.recoveryPending) return { actions: [{ kind: 'resume-recovery' }], condition: 'recovering' };
  // An older runtime (put back by hand, or by its own update rollback) doesn't record the user's
  // choices (its `autostart disable` doesn't): acting on them could undo one. Report only.
  if (s.installed.exists && s.installed.version && olderThan(s.installed.version, MIN_RUNTIME))
    return {
      actions: [],
      condition: 'runtime-too-old',
      note: `the installed ${s.installed.version} predates the Guardian (${MIN_RUNTIME})`,
    };

  const actions: Action[] = [];
  // Known good: the installed version has run with the same process for a while.
  if (
    s.agent.state === 'held' &&
    m.agentSince !== undefined &&
    s.now - m.agentSince >= t.stableMs &&
    s.installed.exists &&
    s.installed.version &&
    s.installed.fingerprint &&
    s.agent.version === s.installed.version &&
    !m.bad.includes(s.installed.version) &&
    (m.lkg?.fingerprint !== s.installed.fingerprint || m.lkg?.version !== s.installed.version)
  )
    actions.push({
      kind: 'record-lkg',
      lkg: { version: s.installed.version, fingerprint: s.installed.fingerprint, at: s.now },
    });

  if (s.desired.state === 'stopped') return { actions, condition: 'stopped-on-purpose' };
  if (!s.paired) return { actions, condition: 'not-paired' };

  // 3. The supervisor (only if the user wants supervision).
  if (s.supervisor.state === 'free') {
    if (s.intent.supervision !== 'on') return { actions, condition: 'supervision-off' };
    const down = s.now - (m.supervisorDownSince ?? s.now);
    if (!s.supervisorTask.installed) {
      if (down >= 30_000 && s.now - (m.lastTaskRegister ?? 0) >= t.taskRegisterEveryMs) {
        if (!s.supervisorScriptOk) actions.push({ kind: 'restore-supervisor-script' });
        actions.push({ kind: 'register-supervisor-task' }, { kind: 'run-supervisor-task' });
      }
      return { actions, condition: 'supervisor-task-missing' };
    }
    if (/disabled/i.test(s.supervisorTask.status ?? ''))
      // Turned off in Task Scheduler: a choice too. Reported, never undone.
      return { actions, condition: 'supervisor-task-disabled' };
    if (down >= t.supervisorGraceMs && s.now - (m.lastTaskRun ?? 0) >= t.taskRunEveryMs) {
      if (!s.supervisorScriptOk && s.now - (m.lastScriptRestore ?? 0) >= t.taskRunEveryMs)
        actions.push({ kind: 'restore-supervisor-script' });
      actions.push({ kind: 'run-supervisor-task' });
    }
    return { actions, condition: 'supervisor-down' };
  }

  // 4. An update in progress, or one that was cut short.
  const paused = !!s.desired.pauseUntil && Date.parse(s.desired.pauseUntil) > s.now;
  if (paused) {
    if (s.updateRunning) return { actions, condition: 'update-running' };
    if (s.now - (m.pausedSince ?? s.now) < t.interruptedMs) return { actions, condition: 'update-running' };
    if (s.installed.runs === undefined)
      return { actions: [...actions, { kind: 'check-runs' }], condition: 'update-interrupted' };
    if (s.installed.runs)
      return { actions: [...actions, { kind: 'resume-starts' }], condition: 'update-interrupted' };
    const to = verifiedBackup(s, m);
    if (to)
      return {
        actions: [
          ...actions,
          {
            kind: 'rollback',
            to,
            from: s.installed.version,
            why: 'an update was cut short and the installed version does not run',
          },
        ],
        condition: 'update-interrupted',
      };
    return {
      actions,
      condition: 'needs-repair',
      note: 'an update was cut short; no verified version to put back',
    };
  }

  // 5. The agent itself.
  if (s.agent.state === 'held' || s.agent.state === 'unresponsive') {
    // Unresponsive: the supervisor's job (it kills a hung agent).
    const loop = crashLoop(m, s, t);
    if (!loop) return { actions, condition: 'ok' };
  }
  const downFor = s.now - (m.agentDownSince ?? s.now);
  const looping = crashLoop(m, s, t);
  if (!looping && downFor < t.agentDownMs) return { actions, condition: 'agent-starting' };
  const condition: Condition = looping ? 'crash-loop' : 'agent-down';
  const to = verifiedBackup(s, m);
  const installedVersion = s.installed.exists ? s.installed.version : null;
  if (!to)
    return {
      actions,
      condition,
      note: m.lkg ? 'no verified last known good install to roll back to' : 'no version known good yet',
    };
  if (installedVersion === m.lkg?.version && s.installed.fingerprint === m.lkg?.fingerprint)
    // The known good version itself doesn't run: rolling back changes nothing (G3: reinstall).
    return { actions, condition: 'needs-repair', note: 'the last known good version itself does not start' };
  if (m.lastRollbackAt !== undefined && s.now - m.lastRollbackAt < t.rollbackEveryMs)
    return { actions, condition: 'needs-repair', note: 'already rolled back once today' };
  return {
    actions: [
      ...actions,
      {
        kind: 'rollback',
        to,
        from: installedVersion,
        why: looping ? 'it crashes every time it starts' : 'it has not started for minutes',
      },
    ],
    condition,
  };
}

/** Many starts recently, none of which lived long: a crash at start. */
function crashLoop(m: Memory, s: Snapshot, t: typeof TIMING): boolean {
  const recent = m.starts.filter((x) => s.now - x.first < t.crashWindowMs);
  const lived = recent.some(
    (x) => x.last - x.first >= t.crashLivedMs || (x.pid === s.agent.pid && s.now - x.first >= t.crashLivedMs),
  );
  return recent.length >= t.crashStarts && !lived;
}
