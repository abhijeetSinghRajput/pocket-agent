// P0 reliability: the OS lock, desired state, the supervisor's reconciliation, the link's handling
// of rejected credentials / replaced connections, and the command journals.
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { WS_CLOSE } from '@pocket-agent/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { pidFile, runningPid } from '../src/background.js';
import { ExecutingCommands, SeenCommands } from '../src/command-journal.js';
import {
  pauseStarts,
  readDesiredState,
  requestRestart,
  resumeStarts,
  setDesiredRunning,
  setDesiredStopped,
  startsPaused,
} from '../src/desired-state.js';
import { InstanceLock, lockAddress, queryLock, type LockState } from '../src/instance-lock.js';
import { AgentLink } from '../src/link.js';
import { ancestors, looksLikeAgent } from '../src/proc.js';
import {
  quoteArg,
  taskName,
  taskXml,
  windowsSupervisorAction,
  wslSupervisorAction,
} from '../src/scheduled-task.js';
import { restartDelay, Supervisor, type SupervisorDeps } from '../src/supervisor.js';

const dirs: string[] = [];
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const tmp = async () => {
  const d = await mkdtemp(path.join(os.tmpdir(), 'pa-rel-'));
  dirs.push(d);
  return d;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A separate process that holds the agent lock for `home` until killed. */
async function lockHolder(home: string): Promise<{ pid: number; kill: () => void }> {
  const src = path.join(import.meta.dirname, '..', 'src', 'instance-lock.ts');
  const tsx = path.join(import.meta.dirname, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const script = `import(${JSON.stringify('file:///' + src.replace(/\\/g, '/'))}).then(async (m) => {
    const r = await m.InstanceLock.acquire(${JSON.stringify(home)}, 'agent', 'holder');
    if (!('lock' in r)) process.exit(9);
    process.stdout.write('locked ' + process.pid + '\\n');
    setInterval(() => {}, 1000);
  });`;
  const child = spawn(process.execPath, [tsx, '--eval', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  const pid = await new Promise<number>((resolve, reject) => {
    child.stdout!.on('data', (d: Buffer) => {
      const m = /locked (\d+)/.exec(d.toString());
      if (m) resolve(Number(m[1]));
    });
    child.on('exit', (c) => reject(new Error(`holder exited ${c}`)));
  });
  // The real holder (tsx runs the script in a child of its own): killed outright, no cleanup.
  const kill = () => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
    child.kill('SIGKILL');
  };
  cleanups.push(kill);
  return { pid, kill };
}

describe('instance lock', () => {
  it('admits one holder, tells others who it is, and frees on release', async () => {
    const home = await tmp();
    expect((await queryLock(home, 'agent')).state).toBe('free');
    const a = await InstanceLock.acquire(home, 'agent', '1.0.0');
    expect('lock' in a).toBe(true);
    const b = await InstanceLock.acquire(home, 'agent', '2.0.0');
    expect(b).toEqual({
      held: { state: 'held', info: expect.objectContaining({ pid: process.pid, version: '1.0.0' }) },
    });
    // Roles are separate locks.
    const sup = await InstanceLock.acquire(home, 'supervisor', '1.0.0');
    expect('lock' in sup).toBe(true);
    if ('lock' in a) a.lock.release();
    if ('lock' in sup) sup.lock.release();
    await sleep(50);
    expect((await queryLock(home, 'agent')).state).toBe('free');
  });

  it('is freed by the OS when the holder is killed outright (no stale lock)', async () => {
    const home = await tmp();
    const holder = await lockHolder(home);
    const held = await queryLock(home, 'agent');
    expect(held).toMatchObject({ state: 'held', info: { pid: holder.pid } });
    expect(await runningPid(home)).toBe(holder.pid);
    holder.kill();
    let s: LockState = held;
    for (let i = 0; i < 50 && s.state !== 'free'; i++) {
      await sleep(100);
      s = await queryLock(home, 'agent');
    }
    expect(s.state).toBe('free');
    const again = await InstanceLock.acquire(home, 'agent', '1.0.0');
    expect('lock' in again).toBe(true);
    if ('lock' in again) again.lock.release();
  });

  it('reports a holder that accepts but never answers as unresponsive (a hung agent)', async () => {
    const home = await tmp();
    const silent = net.createServer(() => undefined);
    await new Promise<void>((r) => silent.listen(lockAddress(home, 'agent'), r));
    cleanups.push(() => new Promise((r) => silent.close(r)));
    expect((await queryLock(home, 'agent', 300)).state).toBe('unresponsive');
  });

  it('never takes a live but unrelated PID in agent.pid for a running agent (PID reuse)', async () => {
    const home = await tmp();
    // process.ppid is alive and is not a Pocket Agent agent.
    await writeFile(pidFile(home), String(process.ppid));
    expect(await runningPid(home)).toBeNull();
  });

  it('recognises an older agent (from before the lock) by its PID file and command line', async () => {
    const home = await tmp();
    const dir = await tmp();
    const fakeCli = path.join(dir, 'cli.js');
    await writeFile(fakeCli, 'setInterval(() => {}, 1000);');
    const child = spawn(process.execPath, [fakeCli, 'start'], { stdio: 'ignore' });
    cleanups.push(() => child.kill('SIGKILL'));
    await sleep(300);
    await writeFile(pidFile(home), String(child.pid));
    expect(await runningPid(home)).toBe(child.pid);
  }, 30_000);
});

describe('process helpers', () => {
  it('walks parents and recognises the agent command line', () => {
    const table = [
      { pid: 10, ppid: 1, cmd: 'node C:\\x\\cli.js start' },
      { pid: 20, ppid: 10, cmd: 'codex app-server' },
      { pid: 30, ppid: 20, cmd: 'powershell -Command pocket-agent stop' },
    ];
    expect(ancestors(table, 30)).toEqual([20, 10, 1]);
    expect(looksLikeAgent('"C:\\node.exe" "C:\\a\\dist\\cli.js" start')).toBe(true);
    expect(looksLikeAgent('node cli.js start --background')).toBe(false);
    expect(looksLikeAgent('node cli.js status')).toBe(false);
  });
});

describe('desired state', () => {
  it('defaults to running, remembers deliberate stops, restarts and pauses', async () => {
    const home = await tmp();
    expect(readDesiredState(home).state).toBe('running');
    setDesiredStopped(home, 'user_stop');
    expect(readDesiredState(home)).toMatchObject({ state: 'stopped', reason: 'user_stop' });
    const id = requestRestart(home);
    expect(readDesiredState(home)).toMatchObject({ state: 'running', restart: { id } });
    setDesiredRunning(home);
    expect(readDesiredState(home).restart?.id).toBe(id); // a pending restart is kept
    pauseStarts(home, 60_000);
    expect(startsPaused(readDesiredState(home))).toBe(true);
    resumeStarts(home);
    expect(startsPaused(readDesiredState(home))).toBe(false);
  });
});

/** A world the supervisor reconciles against, with a clock. */
function world() {
  const w = {
    t: 1_000_000,
    lock: { state: 'free' } as LockState,
    paired: true,
    desired: { state: 'running', at: '' } as ReturnType<typeof readDesiredState>,
    spawned: [] as number[],
    killed: [] as number[],
    shutdowns: 0,
    handled: null as string | null,
    nextPid: 100,
    shutdownWorks: true,
    logs: [] as string[],
  };
  const deps: SupervisorDeps = {
    now: () => w.t,
    log: (_l, m) => void w.logs.push(m),
    agentLock: async () => w.lock,
    paired: () => w.paired,
    desired: () => w.desired,
    spawnAgent: async () => {
      const pid = w.nextPid++;
      w.spawned.push(pid);
      return pid;
    },
    requestShutdown: async () => {
      w.shutdowns++;
      if (w.shutdownWorks) w.lock = { state: 'free' };
      return w.shutdownWorks;
    },
    killTree: async (pid) => {
      w.killed.push(pid);
      w.lock = { state: 'free' };
    },
    hungAgentPid: async () => 77,
    handledRestart: { get: () => w.handled, set: (id) => void (w.handled = id) },
  };
  const held = (pid: number) =>
    ({ state: 'held', info: { role: 'agent', pid, version: '1', since: 0 } }) as LockState;
  return { w, deps, held };
}

describe('supervisor', () => {
  it('starts a missing agent, then leaves a running one alone (also one it did not start)', async () => {
    const { w, deps, held } = world();
    const s = new Supervisor(deps);
    expect(await s.tick()).toBe('started');
    w.lock = held(100);
    w.t += 3_000;
    expect(await s.tick()).toBe('running');
    const adopted = new Supervisor(deps);
    w.lock = held(555);
    expect(await adopted.tick()).toBe('running');
    expect(w.spawned).toEqual([100]);
  });

  it('restarts a crashed agent at once, and backs off when it keeps crashing', async () => {
    const { w, deps, held } = world();
    const s = new Supervisor(deps, { startGraceMs: 5_000, stableMs: 120_000 });
    await s.tick(); // start #1
    w.lock = held(100);
    w.t += 300_000; // ran for 5 minutes: stable
    await s.tick();
    w.lock = { state: 'free' }; // crash
    w.t += 3_000;
    expect(await s.tick()).toBe('started'); // at once
    // Now it dies right after every start.
    let starts = w.spawned.length;
    const startTimes: number[] = [];
    for (let i = 0; i < 400; i++) {
      w.t += 1_000;
      if ((await s.tick()) === 'started') startTimes.push(w.t);
    }
    starts = w.spawned.length - starts;
    expect(starts).toBeGreaterThan(3);
    expect(starts).toBeLessThan(15); // backoff: not a tight loop
    const gaps = startTimes.slice(1).map((t, i) => t - startTimes[i]!);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(61_000); // never waits longer than a minute
    expect(restartDelay(10)).toBe(60_000);
  });

  it('respects a deliberate stop, an unpaired PC and a paused update', async () => {
    const { w, deps } = world();
    const s = new Supervisor(deps);
    w.desired = { state: 'stopped', reason: 'user_stop', at: '' };
    expect(await s.tick()).toBe('stopped');
    w.desired = { state: 'running', at: '' };
    w.paired = false;
    expect(await s.tick()).toBe('not-paired');
    w.paired = true;
    w.desired = { state: 'running', at: '', pauseUntil: new Date(w.t + 60_000).toISOString() };
    expect(await s.tick()).toBe('paused');
    expect(w.spawned).toEqual([]);
  });

  it('performs a requested restart once: clean shutdown, then a new agent', async () => {
    const { w, deps, held } = world();
    const s = new Supervisor(deps);
    w.lock = held(42);
    w.desired = { state: 'running', at: '', restart: { id: 'r1', at: '' } };
    expect(await s.tick()).toBe('restarting');
    expect(w.shutdowns).toBe(1);
    expect(await s.tick()).toBe('started');
    expect(w.handled).toBe('r1');
    w.lock = held(100);
    w.t += 3_000;
    expect(await s.tick()).toBe('running'); // not again
    // A new supervisor (after its own restart) doesn't repeat it either.
    expect(await new Supervisor(deps).tick()).toBe('running');
    expect(w.spawned).toEqual([100]);
  });

  it('forces a restart when the agent ignores the clean shutdown', async () => {
    const { w, deps, held } = world();
    w.shutdownWorks = false;
    const s = new Supervisor(deps);
    w.lock = held(42);
    w.desired = { state: 'running', at: '', restart: { id: 'r2', at: '' } };
    await s.tick();
    expect(w.killed).toEqual([42]);
    expect(await s.tick()).toBe('started');
  });

  it('kills and restarts an agent that stops answering (hang)', async () => {
    const { w, deps } = world();
    const s = new Supervisor(deps, { hangMs: 60_000 });
    w.lock = { state: 'unresponsive' };
    expect(await s.tick()).toBe('running');
    w.t += 30_000;
    expect(await s.tick()).toBe('running');
    w.t += 31_000;
    expect(await s.tick()).toBe('killed-hung');
    expect(w.killed).toEqual([77]);
    w.t += 3_000;
    expect(await s.tick()).toBe('started');
  });

  it('exits when its own code changed (an update), so the OS starts the new one', async () => {
    const { deps } = world();
    const s = new Supervisor({ ...deps, selfChanged: () => true });
    expect(await s.tick()).toBe('exit');
  });
});

describe('scheduled task', () => {
  it('runs as the user with no elevation, at sign-in and every minute, one instance', () => {
    const xml = taskXml({
      userId: 'PC\\me',
      command: 'C:\\Windows\\System32\\conhost.exe',
      args: ['--headless', 'C:\\Program Files\\nodejs\\node.exe', 'C:\\a b\\supervisor.js'],
    });
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>');
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(xml).toContain('<LogonTrigger>');
    expect(xml).toContain('<Interval>PT1M</Interval>');
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(xml).toContain('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>');
    expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
    expect(xml).toContain('&quot;C:\\Program Files\\nodejs\\node.exe&quot;');
  });

  it('names a test home differently from the real one (never touches the real task)', () => {
    const real = 'C:\\Users\\u\\AppData\\Roaming\\PocketAgent';
    expect(taskName(real, real)).toBe('Pocket Agent');
    expect(taskName('C:\\tmp\\pa-test', real)).toMatch(/^Pocket Agent [0-9a-f]{8}$/);
    expect(windowsSupervisorAction('node.exe', 's.js', real, real, 'C:\\Windows').args).toEqual([
      '--headless',
      'node.exe',
      's.js',
    ]);
    expect(windowsSupervisorAction('node.exe', 's.js', 'C:\\t', real, 'C:\\Windows').args).toEqual([
      '--headless',
      'node.exe',
      's.js',
      '--home',
      'C:\\t',
    ]);
    expect(quoteArg('C:\\a b\\')).toBe('"C:\\a b\\\\"');
  });

  it('WSL: Windows runs the supervisor inside the distro through wsl.exe (keeps the distro up)', () => {
    const a = wslSupervisorAction(
      'Ubuntu',
      '/usr/bin/node',
      '/home/u/.config/pocket-agent/supervisor/supervisor.js',
      '/home/u/.config/pocket-agent',
      '/home/u/.config/pocket-agent',
    );
    expect(a.command).toBe('C:\\Windows\\System32\\conhost.exe');
    expect(a.args).toEqual([
      '--headless',
      'C:\\Windows\\System32\\wsl.exe',
      '-d',
      'Ubuntu',
      '--exec',
      '/usr/bin/node',
      '/home/u/.config/pocket-agent/supervisor/supervisor.js',
    ]);
    expect(
      wslSupervisorAction('Ubuntu', 'n', 's', '/tmp/t', '/home/u/.config/pocket-agent').args.slice(-2),
    ).toEqual(['--home', '/tmp/t']);
  });
});

// ── Link: rejected credentials and replaced connections are retried, revocation is final ──────

const DEVICE = '0190c1a0-0000-7000-8000-000000000001';
const SECRET = 's'.repeat(43);

async function fakeServer() {
  const wss = new WebSocketServer({ noServer: true });
  const server: Server = createServer();
  const f = {
    url: '',
    upgrades: 0,
    auth: [] as string[],
    /** Answer the next upgrades with this (status, body, hang = never end the body). */
    reject: [] as Array<{ status: number; body: string; hang?: boolean }>,
    sockets: [] as WebSocket[],
  };
  const raw = new Set<Duplex>();
  server.on('upgrade', (req: IncomingMessage, socket, head) => {
    socket.on('error', () => undefined);
    raw.add(socket);
    f.upgrades++;
    f.auth.push(String(req.headers.authorization));
    const r = f.reject.shift();
    if (r) {
      const head2 = `HTTP/1.1 ${r.status} X\r\ncontent-type: application/json\r\ncontent-length: ${r.hang ? r.body.length + 100 : r.body.length}\r\n\r\n${r.body}`;
      if (r.hang) socket.write(head2);
      else socket.end(head2);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => f.sockets.push(ws));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  f.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        f.sockets.forEach((s) => s.terminate());
        raw.forEach((s) => s.destroy());
        wss.close();
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return f;
}

function newLink(url: string, extra: Partial<ConstructorParameters<typeof AgentLink>[0]> = {}) {
  const link = new AgentLink({
    apiUrl: url,
    deviceId: DEVICE,
    secret: SECRET,
    agentVersion: 't',
    platform: 'windows',
    backoff: { baseMs: 10, maxMs: 20 },
    authBackoffMs: [50, 100],
    replacedBackoffMs: [50, 100],
    ...extra,
  });
  cleanups.push(() => link.stop());
  return link;
}

const until = async (check: () => boolean, ms = 5_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await sleep(20);
  }
};

describe('link', () => {
  it('retries rejected credentials (reloading the secret) instead of giving up', async () => {
    const f = await fakeServer();
    f.reject.push(
      { status: 401, body: '{"error":"unauthorized"}' },
      { status: 401, body: '{"error":"unauthorized"}' },
    );
    let reloads = 0;
    const link = newLink(f.url, { reloadSecret: async () => (++reloads, 'n'.repeat(43)) });
    const stopped: string[] = [];
    const rejected: number[] = [];
    link.on('stopped', (r) => void stopped.push(r));
    link.on('authRejected', (n) => void rejected.push(n));
    link.start();
    await until(() => link.isOpen);
    expect(rejected).toEqual([1, 2]);
    expect(reloads).toBe(2);
    expect(f.auth.at(-1)).toContain('n'.repeat(43)); // the reloaded secret is used
    expect(stopped).toEqual([]);
    expect(link.authProblem).toBe(false);
  });

  it('stops for good only on an explicit revocation', async () => {
    const f = await fakeServer();
    f.reject.push({ status: 401, body: '{"error":"device_revoked"}' });
    const link = newLink(f.url);
    const stopped: string[] = [];
    link.on('stopped', (r) => void stopped.push(r));
    link.start();
    await until(() => stopped.length > 0);
    expect(stopped).toEqual(['revoked']);
    await sleep(300);
    expect(f.upgrades).toBe(1);
  });

  it('does not hang when a 401 body never ends', async () => {
    const f = await fakeServer();
    f.reject.push({ status: 401, body: '{"error":"unauth', hang: true });
    const link = newLink(f.url);
    link.start();
    await until(() => link.isOpen, 15_000);
    expect(f.upgrades).toBe(2);
  }, 20_000);

  it('backs off after "replaced" and keeps running (no exit, no tight loop)', async () => {
    const f = await fakeServer();
    const link = newLink(f.url, { replacedBackoffMs: [400, 800] });
    const replaced: number[] = [];
    const stopped: string[] = [];
    link.on('replaced', (n) => void replaced.push(n));
    link.on('stopped', (r) => void stopped.push(r));
    link.start();
    await until(() => link.isOpen);
    f.sockets.at(-1)!.close(WS_CLOSE.REPLACED, 'replaced');
    await until(() => replaced.length === 1);
    const at = f.upgrades;
    await sleep(200);
    expect(f.upgrades).toBe(at); // waiting, not hammering
    await until(() => link.isOpen, 3_000);
    expect(stopped).toEqual([]);
  });
});

// ── Journals ──────────────────────────────────────────────────────────────────────────────────

describe('command journals', () => {
  it('keeps commands that were executing across a restart, once', async () => {
    const home = await tmp();
    const a = new ExecutingCommands(home);
    a.start('c1', 's1');
    a.start('c2');
    a.finish('c2');
    const b = new ExecutingCommands(home); // the next run
    expect(b.takeLeftovers()).toEqual([expect.objectContaining({ commandId: 'c1', sessionId: 's1' })]);
    expect(new ExecutingCommands(home).takeLeftovers()).toEqual([]);
  });

  it('remembers command ids from earlier runs (not this one)', async () => {
    const home = await tmp();
    const a = new SeenCommands(home);
    a.add('x');
    expect(a.takenBefore('x')).toBe(false);
    const b = new SeenCommands(home);
    expect(b.takenBefore('x')).toBe(true);
    expect(b.takenBefore('y')).toBe(false);
  });
});
