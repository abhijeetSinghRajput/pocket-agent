// brain.json: the Guardian's decision rules as traces. Each case is a memory and a series of
// snapshots; for every snapshot the port must produce memory' = observe(memory, snapshot), then
// decision = decide(memory', snapshot), and carry memory' to the next snapshot.
import {
  decide,
  MIN_RUNTIME,
  observe,
  olderThan,
  TIMING,
  type Memory,
  type Snapshot,
} from '../../src/guardian/brain.js';
import { plain, prng, type Fixture } from './util.js';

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

interface Trace {
  timing?: Partial<typeof TIMING>;
  memory: Memory;
  steps: Snapshot[];
}

/** The hand-written cases (each test of guardian-brain.test.ts, as a trace). */
function written(): Array<{ name: string; input: Trace }> {
  const out: Array<{ name: string; input: Trace }> = [];
  const add = (name: string, memory: Memory, steps: Snapshot[]) =>
    out.push({ name, input: { memory, steps } });

  add('guardian off exits', mem(), [snap({ intent: { supervision: 'on', guardian: 'off' } })]);
  add('guardian intent missing exits', mem(), [snap({ intent: { supervision: 'on' } })]);
  for (const reason of ['disconnect', 'uninstall', 'revoked'])
    add(`${reason}: removes itself`, mem(), [
      snap({ desired: { state: 'stopped', reason }, agent: { state: 'free' } }),
    ]);
  {
    const s = (now: number) =>
      snap({
        now,
        desired: { state: 'stopped', reason: 'user_stop' },
        agent: { state: 'free' },
        supervisor: { state: 'free' },
      });
    add('stopped on purpose: nothing started', mem(), [s(T0), s(T0 + 10 * MIN)]);
  }
  {
    const s = (now: number) =>
      snap({
        now,
        intent: { supervision: 'off', guardian: 'on' },
        supervisor: { state: 'free' },
        supervisorTask: { installed: false },
      });
    add('supervision off: missing task stays missing', mem(), [s(T0), s(T0 + 10 * MIN)]);
  }
  {
    const s = (now: number) =>
      snap({ now, supervisor: { state: 'free' }, supervisorTask: { installed: true, status: 'Disabled' } });
    add('disabled supervisor task is reported only', mem(), [s(T0), s(T0 + 10 * MIN)]);
    // /disabled/i folds ASCII only here: a dotted capital I (U+0130) is not "i".
    for (const status of ['DISABLED', 'Task disabled by policy', 'DİSABLED'])
      add(`status "${status}"`, mem(), [
        snap({ supervisor: { state: 'free' }, supervisorTask: { installed: true, status } }),
        snap({
          now: T0 + 10 * MIN,
          supervisor: { state: 'free' },
          supervisorTask: { installed: true, status },
        }),
      ]);
  }
  {
    const s = (now: number) =>
      snap({ now, paired: false, agent: { state: 'free' }, supervisor: { state: 'free' } });
    add('not paired', mem(), [s(T0), s(T0 + 10 * MIN)]);
  }
  {
    const s = (now: number) => snap({ now, supervisor: { state: 'free' } });
    add('supervisor down: waits for grace', mem(), [s(T0), s(T0 + 60_000)]);
    add('supervisor down: runs task after grace', mem(), [
      s(T0),
      s(T0 + 60_000),
      s(T0 + TIMING.supervisorGraceMs),
    ]);
    add(
      'supervisor down: not again right after a task run',
      mem({ supervisorDownSince: T0, lastTaskRun: T0 + TIMING.supervisorGraceMs }),
      [s(T0 + TIMING.supervisorGraceMs + 30_000)],
    );
  }
  {
    const s = (now: number) =>
      snap({
        now,
        supervisor: { state: 'free' },
        supervisorTask: { installed: false },
        supervisorScriptOk: false,
      });
    add('missing task re-registered with script restored', mem(), [s(T0), s(T0 + 31_000)]);
  }
  {
    const s = (now: number) => snap({ now, supervisor: { state: 'free' }, agent: { state: 'free' } });
    add('never touches the agent while the supervisor is down', mem(), [s(T0), s(T0 + 20 * MIN)]);
  }
  {
    const s = (now: number) => snap({ now, agent: { state: 'held', pid: 7, version: '3.17.3' } });
    add('lkg: not yet at 9 minutes', mem({ lkg: undefined }), [s(T0), s(T0 + 9 * MIN)]);
    add('lkg: recorded at 10 minutes', mem({ lkg: undefined }), [s(T0), s(T0 + 10 * MIN)]);
    add('lkg: a bad version is never recorded', mem({ bad: ['3.17.3'] }), [s(T0), s(T0 + 30 * MIN)]);
  }
  const down = (now: number, over: Partial<Snapshot> = {}) =>
    snap({ now, agent: { state: 'free' }, ...over });
  add('agent down: not yet at 2 minutes', mem(), [down(T0), down(T0 + 2 * MIN)]);
  add('agent down: rolled back after agentDownMs', mem(), [
    down(T0),
    down(T0 + 2 * MIN),
    down(T0 + TIMING.agentDownMs),
  ]);
  add(
    'crash loop rolled back',
    mem(),
    [0, 1, 2, 3].map((i) =>
      snap({ now: T0 + i * 30_000, agent: { state: 'held', pid: 200 + i, version: '3.17.3' } }),
    ),
  );
  add(
    'agent running for an hour: never rolled back',
    mem(),
    Array.from({ length: 60 }, (_, i) =>
      snap({ now: T0 + i * MIN, agent: { state: 'held', pid: 9, version: '3.17.3' } }),
    ),
  );
  {
    const backups = [{ dir: 'x', exists: true, version: '3.17.2', fingerprint: 'tampered' }];
    add('tampered backup not trusted', mem(), [down(T0, { backups }), down(T0 + 5 * MIN, { backups })]);
  }
  {
    const installed = { exists: true, version: '3.17.2', fingerprint: 'fp-good' };
    add('lkg itself not starting: needs-repair', mem(), [
      down(T0, { installed }),
      down(T0 + 5 * MIN, { installed }),
    ]);
  }
  add('at most once a day', mem({ lastRollbackAt: T0 - 60 * MIN }), [down(T0), down(T0 + 5 * MIN)]);
  add('no lkg yet: reports only', mem({ lkg: undefined }), [down(T0), down(T0 + 5 * MIN)]);
  {
    const paused = (now: number, over: Partial<Snapshot> = {}) =>
      snap({
        now,
        agent: { state: 'free' },
        desired: { state: 'running', pauseUntil: new Date(T0 + 15 * MIN).toISOString() },
        ...over,
      });
    add('paused, update running: nothing', mem(), [
      paused(T0, { updateRunning: true }),
      paused(T0 + 10 * MIN, { updateRunning: true }),
    ]);
    add('paused, no update for 2 minutes: check-runs', mem(), [paused(T0), paused(T0 + 2 * MIN)]);
    add('paused, installed runs: resume-starts', mem(), [
      paused(T0),
      paused(T0 + 2 * MIN, {
        installed: { exists: true, version: '3.17.3', fingerprint: 'fp-new', runs: true },
      }),
    ]);
    const gone = { exists: false, version: null, fingerprint: null, runs: false };
    add('paused, installed does not run: rollback', mem(), [
      paused(T0, { installed: gone }),
      paused(T0 + 2 * MIN, { installed: gone }),
    ]);
    add('paused, does not run, no lkg: needs-repair', mem({ lkg: undefined }), [
      paused(T0, { installed: gone }),
      paused(T0 + 2 * MIN, { installed: gone }),
    ]);
    add('pauseUntil in the past is not paused', mem(), [
      snap({
        agent: { state: 'free' },
        desired: { state: 'running', pauseUntil: new Date(T0 - MIN).toISOString() },
      }),
    ]);
  }
  add('recovery pending first', mem(), [snap({ recoveryPending: true, agent: { state: 'free' } })]);
  {
    const s = (now: number) =>
      snap({
        now,
        installed: { exists: true, version: '3.16.2', fingerprint: 'fp-old' },
        supervisor: { state: 'free' },
        supervisorTask: { installed: false },
        agent: { state: 'free' },
      });
    add('older runtime: reports only', mem(), [s(T0), s(T0 + 20 * MIN)]);
  }
  {
    const s = (now: number) => snap({ now, agent: { state: 'free' }, updateLocked: true });
    add('update lock held: nothing however long', mem(), [s(T0), s(T0 + 20 * MIN)]);
  }
  {
    const pause = { state: 'running' as const, pauseUntil: new Date(T0 + 30 * MIN).toISOString() };
    const seq = [
      down(T0),
      down(T0 + 10 * MIN),
      down(T0 + 11 * MIN, { desired: pause, updateLocked: true, updateRunning: true }),
      down(T0 + 12 * MIN),
    ];
    add('down before an update does not count after it', mem(), seq);
    add('...unless the new version really does not start', mem(), [
      ...seq,
      down(T0 + 12 * MIN + TIMING.agentDownMs),
    ]);
  }
  add('unresponsive agent is the supervisor job', mem(), [
    snap({ agent: { state: 'unresponsive' } }),
    snap({ now: T0 + 10 * MIN, agent: { state: 'unresponsive' } }),
  ]);
  add('custom timing (test overrides)', mem(), [down(T0), down(T0 + 20_000)]);
  out[out.length - 1]!.input.timing = { agentDownMs: 15_000 };
  return out;
}

/**
 * Random traces from a fixed seed: thousands of branches cheaply pinned. A trace is "sticky": each
 * step keeps the previous snapshot and changes one part of it now and then (as a real PC does), so
 * timers such as agentDownMs, supervisorGraceMs and the crash window actually run out.
 */
function random(count: number): Array<{ name: string; input: Trace }> {
  const r = prng(20261227);
  const versions = ['3.16.2', '3.17.0', '3.17.2', '3.17.2', '3.17.3', '3.18.0-beta.1', '3.18.2'];
  const fps = ['fp-good', 'fp-good', 'fp-new', 'fp-x', null];
  const parts = {
    intent: (): Snapshot['intent'] => ({
      ...(r.chance(0.95) ? { supervision: r.chance(0.85) ? 'on' : 'off' } : {}),
      ...(r.chance(0.98) ? { guardian: r.chance(0.97) ? 'on' : 'off' } : {}),
    }),
    desired: (now: number): Snapshot['desired'] =>
      r.chance(0.88)
        ? {
            state: 'running',
            ...(r.chance(0.2) ? { pauseUntil: new Date(now + r.int(-5, 15) * MIN).toISOString() } : {}),
          }
        : {
            state: 'stopped',
            ...(r.chance(0.9)
              ? {
                  reason: r.pick([
                    'user_stop',
                    'user_stop',
                    'user_stop',
                    'disconnect',
                    'uninstall',
                    'revoked',
                  ]),
                }
              : {}),
          },
    agent: (pid: number, iv: string | null): Snapshot['agent'] => {
      const st = r.pick(['held', 'held', 'held', 'free', 'free', 'unresponsive'] as const);
      return st === 'held'
        ? {
            state: 'held',
            pid,
            ...(r.chance(0.9) ? { version: r.chance(0.8) && iv ? iv : r.pick(versions) } : {}),
          }
        : { state: st };
    },
    supervisor: (): Snapshot['supervisor'] =>
      r.chance(0.7)
        ? { state: 'held', pid: 50 }
        : { state: r.pick(['free', 'free', 'unresponsive'] as const) },
    supervisorTask: (): Snapshot['supervisorTask'] =>
      r.chance(0.85)
        ? {
            installed: true,
            ...(r.chance(0.9)
              ? { status: r.pick(['Running', 'Ready', 'Ready', 'Disabled', 'disabled']) }
              : {}),
          }
        : { installed: false },
    installed: (): Snapshot['installed'] =>
      r.chance(0.9)
        ? {
            exists: true,
            version: r.pick(versions),
            fingerprint: r.pick(fps),
            ...(r.chance(0.4) ? { runs: r.chance(0.5) } : {}),
          }
        : { exists: false, version: null, fingerprint: null, ...(r.chance(0.5) ? { runs: false } : {}) },
    backups: (): Snapshot['backups'] =>
      Array.from({ length: r.int(0, 2) }, (_, k) => ({
        dir: `C:/p/pocket-agent.previous${k ? `-${k}` : ''}`,
        exists: r.chance(0.9),
        version: r.chance(0.6) ? '3.17.2' : r.pick(versions),
        fingerprint: r.chance(0.6) ? 'fp-good' : r.pick(fps),
      })),
  };
  const out: Array<{ name: string; input: Trace }> = [];
  for (let i = 0; i < count; i++) {
    let now = T0 + r.int(0, 1000) * 1000;
    const memory: Memory = {
      starts: [],
      bad: r.chance(0.15) ? [r.pick(versions)] : [],
      ...(r.chance(0.8)
        ? {
            lkg: r.chance(0.7)
              ? { ...LKG }
              : {
                  version: r.pick(versions),
                  fingerprint: r.pick(['fp-good', 'fp-new']),
                  at: T0 - r.int(1, 99) * MIN,
                },
          }
        : {}),
      ...(r.chance(0.2) ? { lastRollbackAt: now - r.int(1, 48) * 60 * MIN } : {}),
      ...(r.chance(0.2) ? { lastTaskRun: now - r.int(0, 10) * MIN } : {}),
      ...(r.chance(0.2) ? { lastTaskRegister: now - r.int(0, 10) * MIN } : {}),
      ...(r.chance(0.1) ? { lastScriptRestore: now - r.int(0, 10) * MIN } : {}),
    };
    let pid = r.int(100, 200);
    const installed = parts.installed();
    let cur: Snapshot = {
      now,
      intent: parts.intent(),
      desired: parts.desired(now),
      paired: r.chance(0.95),
      agent: parts.agent(pid, installed.version),
      supervisor: parts.supervisor(),
      supervisorTask: parts.supervisorTask(),
      supervisorScriptOk: r.chance(0.8),
      installed,
      backups: parts.backups(),
      updateRunning: r.chance(0.1),
      updateLocked: r.chance(0.05),
      recoveryPending: r.chance(0.03),
    };
    const steps: Snapshot[] = [cur];
    const n = r.int(2, 10);
    for (let j = 1; j < n; j++) {
      now += r.pick([5_000, 30_000, 30_000, 30_000, 60_000, 90_000, 3 * MIN, 11 * MIN]);
      const next: Snapshot = { ...structuredClone(cur), now };
      // A crashing agent comes back with a new PID.
      if (next.agent.state === 'held' && r.chance(0.4)) next.agent = { ...next.agent, pid: ++pid };
      if (r.chance(0.35)) {
        switch (r.int(0, 11)) {
          case 0:
            next.intent = parts.intent();
            break;
          case 1:
            next.desired = parts.desired(now);
            break;
          case 2:
            next.paired = !next.paired;
            break;
          case 3:
          case 4:
            next.agent = parts.agent(++pid, next.installed.version);
            break;
          case 5:
            next.supervisor = parts.supervisor();
            break;
          case 6:
            next.supervisorTask = parts.supervisorTask();
            break;
          case 7:
            next.supervisorScriptOk = !next.supervisorScriptOk;
            break;
          case 8:
            next.installed = parts.installed();
            break;
          case 9:
            next.updateRunning = !next.updateRunning;
            break;
          case 10:
            next.updateLocked = r.chance(0.3);
            break;
          default:
            next.recoveryPending = r.chance(0.2);
        }
      }
      steps.push(next);
      cur = next;
    }
    out.push({ name: `random #${i}`, input: { memory, steps } });
  }
  return out;
}

export const brainFixture: Fixture<Trace, { timing: typeof TIMING; minRuntime: string }> = {
  name: 'brain',
  describe:
    'Decision traces. For each step: memory = observe(memory, step); decision = decide(memory, step); expect[i] = {memory, decision}. ' +
    'timing = context.timing with input.timing merged over it.',
  context: () => ({ timing: { ...TIMING }, minRuntime: MIN_RUNTIME }),
  notes: [
    'Absent optional fields are absent in JSON (never null), except PackageView.version/fingerprint, which are null when unknown.',
    'desired.pauseUntil is an ISO 8601 string compared with Date.parse.',
    'supervisorTask.status "disabled" matches case-insensitively (/disabled/i).',
    'Action order matters; record-lkg comes first when present.',
  ],
  inputs: () => [...written(), ...random(250)],
  evaluate: (t, ctx) => {
    const timing = { ...ctx.timing, ...(t.timing ?? {}) };
    let m = t.memory;
    return t.steps.map((s) => {
      m = observe(m, s, timing);
      return plain({ memory: m, decision: decide(m, s, timing) });
    });
  },
};

export const versionFixture: Fixture<{ a: string; b: string }> = {
  name: 'version-order',
  describe:
    'olderThan(a, b): a < b, comparing major.minor.patch numerically; a pre-release tag counts as its release.',
  inputs: () =>
    [
      ['3.17.1-p0test', '3.17.0'],
      ['3.17.0', '3.17.0'],
      ['3.16.9', '3.17.0'],
      ['3.9.0', '3.10.0'],
      ['3.18.0-beta.1', '3.18.0'],
      ['3.18.0', '3.18.0-beta.1'],
      ['4.0.0', '3.99.99'],
      ['3.17', '3.17.0'],
      ['3', '3.0.1'],
      ['x.y.z', '0.0.1'],
      ['', '0.0.0'],
      ['3.17.0.9', '3.17.0'],
      ['03.017.000', '3.17.0'],
      ['3.17.1', '3.17.10'],
    ].map(([a, b]) => ({ name: `${a} < ${b}`, input: { a: a!, b: b! } })),
  evaluate: ({ a, b }) => olderThan(a, b),
};
