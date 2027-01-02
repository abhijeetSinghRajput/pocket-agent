import { describe, expect, it } from 'vitest';
import { decide, observe, olderThan, TIMING, type Memory, type Snapshot } from '../src/guardian/brain.js';

const LKG = { version: '3.17.2', fingerprint: 'fp-good', at: 0 };
const T0 = 1_000_000_000;
const MIN = 60_000;

function snap(over: Partial<Snapshot> = {}): Snapshot {
  return {
    now: T0,
    intent: { supervision: 'on', guardian: 'on' },
    desired: { state: 'running' },
    paired: true,
    agent: { state: 'held', pid: 100, version: '3.17.3' },
    supervisor: { state: 'held', pid: 50 },
    supervisorTask: { installed: true, status: 'Running' },
    supervisorScriptOk: true,
    installed: { exists: true, version: '3.17.3', fingerprint: 'fp-new' },
    backups: [{ dir: 'C:/p/pocket-agent.previous', exists: true, version: '3.17.2', fingerprint: 'fp-good' }],
    updateRunning: false,
    updateLocked: false,
    recoveryPending: false,
    ...over,
  };
}
const mem = (over: Partial<Memory> = {}): Memory => ({ starts: [], bad: [], lkg: LKG, ...over });
/** Feeds a series of snapshots (one per minute) and returns the last decision. */
function run(m: Memory, snaps: Snapshot[]) {
  let mm = m;
  let d = decide(mm, snaps[0]!);
  for (const s of snaps) {
    mm = observe(mm, s);
    d = decide(mm, s);
  }
  return { d, m: mm };
}
const kinds = (d: ReturnType<typeof decide>) => d.actions.map((a) => a.kind);

describe('the user decides first', () => {
  it('a Guardian turned off exits', () => {
    expect(kinds(decide(mem(), snap({ intent: { supervision: 'on', guardian: 'off' } })))).toEqual(['exit']);
    expect(kinds(decide(mem(), snap({ intent: { supervision: 'on' } })))).toEqual(['exit']);
  });
  it('disconnect, uninstall and revocation: it removes itself and nothing else', () => {
    for (const reason of ['disconnect', 'uninstall', 'revoked'])
      expect(
        kinds(decide(mem(), snap({ desired: { state: 'stopped', reason }, agent: { state: 'free' } }))),
      ).toEqual(['remove-self']);
  });
  it('stopped on purpose: nothing is started, whatever is down', () => {
    const s = (now: number) =>
      snap({
        now,
        desired: { state: 'stopped', reason: 'user_stop' },
        agent: { state: 'free' },
        supervisor: { state: 'free' },
      });
    const { d } = run(mem(), [s(T0), s(T0 + 10 * MIN)]);
    expect(d.actions).toEqual([]);
    expect(d.condition).toBe('stopped-on-purpose');
  });
  it('supervision turned off: a missing supervisor task stays missing', () => {
    const s = (now: number) =>
      snap({
        now,
        intent: { supervision: 'off', guardian: 'on' },
        supervisor: { state: 'free' },
        supervisorTask: { installed: false },
      });
    const { d } = run(mem(), [s(T0), s(T0 + 10 * MIN)]);
    expect(kinds(d).filter((k) => k !== 'record-lkg')).toEqual([]);
    expect(d.condition).toBe('supervision-off');
  });
  it('a supervisor task disabled in Task Scheduler is reported, never enabled', () => {
    const s = (now: number) =>
      snap({ now, supervisor: { state: 'free' }, supervisorTask: { installed: true, status: 'Disabled' } });
    const { d } = run(mem(), [s(T0), s(T0 + 10 * MIN)]);
    expect(kinds(d).filter((k) => k !== 'record-lkg')).toEqual([]);
    expect(d.condition).toBe('supervisor-task-disabled');
  });
  it('not paired: nothing to recover', () => {
    const s = (now: number) =>
      snap({ now, paired: false, agent: { state: 'free' }, supervisor: { state: 'free' } });
    expect(run(mem(), [s(T0), s(T0 + 10 * MIN)]).d.actions).toEqual([]);
  });
});

describe('the supervisor (through Task Scheduler only, after the task had its chance)', () => {
  it("waits for the task's own 1-minute repetition, then asks Task Scheduler to start it once", () => {
    const s = (now: number) => snap({ now, supervisor: { state: 'free' } });
    expect(run(mem(), [s(T0), s(T0 + 60_000)]).d.actions).toEqual([]);
    const { d, m } = run(mem(), [s(T0), s(T0 + 60_000), s(T0 + TIMING.supervisorGraceMs)]);
    expect(kinds(d)).toEqual(['run-supervisor-task']);
    // Not again at once (no loop of starts).
    const again = decide(
      { ...m, lastTaskRun: T0 + TIMING.supervisorGraceMs },
      s(T0 + TIMING.supervisorGraceMs + 30_000),
    );
    expect(again.actions).toEqual([]);
  });
  it('a missing task (supervision on) is registered again, with its code restored if corrupt', () => {
    const s = (now: number) =>
      snap({
        now,
        supervisor: { state: 'free' },
        supervisorTask: { installed: false },
        supervisorScriptOk: false,
      });
    const { d } = run(mem(), [s(T0), s(T0 + 31_000)]);
    expect(kinds(d)).toEqual([
      'restore-supervisor-script',
      'register-supervisor-task',
      'run-supervisor-task',
    ]);
  });
  it('never touches the agent itself', () => {
    const s = (now: number) => snap({ now, supervisor: { state: 'free' }, agent: { state: 'free' } });
    const { d } = run(mem(), [s(T0), s(T0 + 20 * MIN)]);
    expect(kinds(d)).not.toContain('rollback');
  });
});

describe('last known good', () => {
  it('is a version that ran with the same process for 10 minutes', () => {
    const s = (now: number) => snap({ now, agent: { state: 'held', pid: 7, version: '3.17.3' } });
    const m0 = mem({ lkg: undefined });
    expect(run(m0, [s(T0), s(T0 + 9 * MIN)]).d.actions).toEqual([]);
    const { d } = run(m0, [s(T0), s(T0 + 10 * MIN)]);
    expect(d.actions).toEqual([
      { kind: 'record-lkg', lkg: { version: '3.17.3', fingerprint: 'fp-new', at: T0 + 10 * MIN } },
    ]);
  });
  it('a version rolled back from is never known good again', () => {
    const s = (now: number) => snap({ now, agent: { state: 'held', pid: 7, version: '3.17.3' } });
    expect(run(mem({ bad: ['3.17.3'] }), [s(T0), s(T0 + 30 * MIN)]).d.actions).toEqual([]);
  });
});

describe('rolling back: only when the agent cannot run, only to the verified known good version', () => {
  const down = (now: number, over: Partial<Snapshot> = {}) =>
    snap({ now, agent: { state: 'free' }, ...over });
  it('a new version that never starts is rolled back after minutes, to .previous verified as known good', () => {
    expect(run(mem(), [down(T0), down(T0 + 2 * MIN)]).d.actions).toEqual([]);
    const { d } = run(mem(), [down(T0), down(T0 + 2 * MIN), down(T0 + TIMING.agentDownMs)]);
    expect(d.actions).toMatchObject([{ kind: 'rollback', from: '3.17.3', to: { version: '3.17.2' } }]);
  });
  it('a crash loop (many short starts) is rolled back', () => {
    const seq = [0, 1, 2, 3].map((i) =>
      snap({ now: T0 + i * 30_000, agent: { state: 'held', pid: 200 + i, version: '3.17.3' } }),
    );
    const { d } = run(mem(), seq);
    expect(d.condition).toBe('crash-loop');
    expect(kinds(d)).toEqual(['rollback']);
  });
  it('a network outage or failed sign-in never rolls back: the agent keeps running (holds its lock)', () => {
    const s = (now: number) => snap({ now, agent: { state: 'held', pid: 9, version: '3.17.3' } });
    const { d } = run(
      mem(),
      Array.from({ length: 60 }, (_, i) => s(T0 + i * MIN)),
    );
    expect(kinds(d)).not.toContain('rollback');
    expect(d.condition).toBe('ok');
  });
  it('a backup whose files differ from the known good install is not trusted', () => {
    const backups = [{ dir: 'x', exists: true, version: '3.17.2', fingerprint: 'tampered' }];
    const { d } = run(mem(), [down(T0, { backups }), down(T0 + 5 * MIN, { backups })]);
    expect(kinds(d)).toEqual([]);
  });
  it('the known good version itself not starting is not "fixed" by rolling back', () => {
    const installed = { exists: true, version: '3.17.2', fingerprint: 'fp-good' };
    const { d } = run(mem(), [down(T0, { installed }), down(T0 + 5 * MIN, { installed })]);
    expect(d.actions).toEqual([]);
    expect(d.condition).toBe('needs-repair');
  });
  it('at most once a day', () => {
    const { d } = run(mem({ lastRollbackAt: T0 - 60 * MIN }), [down(T0), down(T0 + 5 * MIN)]);
    expect(d.actions).toEqual([]);
    expect(d.note).toMatch(/once today/);
  });
  it('no known good version yet: it reports, never guesses', () => {
    const { d } = run(mem({ lkg: undefined }), [down(T0), down(T0 + 5 * MIN)]);
    expect(d.actions).toEqual([]);
  });
});

describe('an update that was cut short', () => {
  const paused = (now: number, over: Partial<Snapshot> = {}) =>
    snap({
      now,
      agent: { state: 'free' },
      desired: { state: 'running', pauseUntil: new Date(T0 + 15 * MIN).toISOString() },
      ...over,
    });
  it('while the update runs: nothing', () => {
    expect(
      run(mem(), [paused(T0, { updateRunning: true }), paused(T0 + 10 * MIN, { updateRunning: true })]).d
        .actions,
    ).toEqual([]);
  });
  it('no update running for 2 minutes: checks the installed version, resumes starts if it runs', () => {
    const { d } = run(mem(), [paused(T0), paused(T0 + 2 * MIN)]);
    expect(kinds(d)).toEqual(['check-runs']);
    const d2 = run(mem(), [
      paused(T0),
      paused(T0 + 2 * MIN, {
        installed: { exists: true, version: '3.17.3', fingerprint: 'fp-new', runs: true },
      }),
    ]).d;
    expect(kinds(d2)).toEqual(['resume-starts']);
  });
  it('the installed version does not run: the verified known good one is put back', () => {
    const installed = { exists: false, version: null, fingerprint: null, runs: false };
    const { d } = run(mem(), [paused(T0, { installed }), paused(T0 + 2 * MIN, { installed })]);
    expect(d.actions).toMatchObject([{ kind: 'rollback', to: { version: '3.17.2' } }]);
  });
});

describe('a recovery cut short', () => {
  it('is finished before anything else', () => {
    expect(kinds(decide(mem(), snap({ recoveryPending: true, agent: { state: 'free' } })))).toEqual([
      'resume-recovery',
    ]);
  });
});

describe('an older runtime under the Guardian (put back to 3.16.x)', () => {
  it('only reports: never re-adds a task its autostart disable removed, never rolls back', () => {
    const installed = { exists: true, version: '3.16.2', fingerprint: 'fp-old' };
    const s = (now: number) =>
      snap({
        now,
        installed,
        supervisor: { state: 'free' },
        supervisorTask: { installed: false },
        agent: { state: 'free' },
      });
    const { d } = run(mem(), [s(T0), s(T0 + 20 * MIN)]);
    expect(d.actions).toEqual([]);
    expect(d.condition).toBe('runtime-too-old');
  });
  it('3.17.x and its pre-releases are not older', () => {
    expect(olderThan('3.17.1-p0test', '3.17.0')).toBe(false);
    expect(olderThan('3.17.0', '3.17.0')).toBe(false);
    expect(olderThan('3.16.9', '3.17.0')).toBe(true);
  });
});

describe('one change to the install at a time (an update vs the Guardian)', () => {
  it('while someone holds the update lock, the Guardian does nothing, however long the agent is down', () => {
    const s = (now: number) => snap({ now, agent: { state: 'free' }, updateLocked: true });
    const { d } = run(mem(), [s(T0), s(T0 + 20 * MIN)]);
    expect(d.actions).toEqual([]);
    expect(d.condition).toBe('update-running');
  });
  it('the agent down before an update does not count after it: a fresh install is never rolled back at once', () => {
    const down = (now: number, over: Partial<Snapshot> = {}) =>
      snap({ now, agent: { state: 'free' }, ...over });
    const pause = { state: 'running' as const, pauseUntil: new Date(T0 + 30 * MIN).toISOString() };
    // Down for 10 minutes (e.g. an earlier problem), then an update runs (paused, locked)...
    const seq = [
      down(T0),
      down(T0 + 10 * MIN),
      down(T0 + 11 * MIN, { desired: pause, updateLocked: true, updateRunning: true }),
      // ...the update has lifted the pause and is about to start the new version.
      down(T0 + 12 * MIN),
    ];
    const { d } = run(mem(), seq);
    expect(d.actions.map((a) => a.kind)).not.toContain('rollback');
    expect(d.condition).toBe('agent-starting');
    // Only if the new version then really doesn't start for the full wait.
    const later = run(mem(), [...seq, down(T0 + 12 * MIN + TIMING.agentDownMs)]).d;
    expect(later.actions.map((a) => a.kind)).toContain('rollback');
  });
});
