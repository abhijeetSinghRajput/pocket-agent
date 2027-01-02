// A "stop" from the app keeps chats running (only the runtime stops). On 26 Dec 2026 such a stop
// ended the running turns of session hosts started by older versions: a host keeps the code it was
// started with, and before 3.18 a host ended its chats on any `state: "stopped"` in
// desired-state.json (3.18 added `keepChats`, which those hosts don't read). Now a keep-chats stop
// is written as its own state, `stopped-keep-chats`, and every reader of this version takes it for
// stopped. These tests cover each reader, and the way back to an older runtime.
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  desiredStateFile,
  forOlderRuntime,
  KEEP_CHATS_STATE,
  keepsChats,
  packageKnowsKeepChatsState,
  pauseStarts,
  rawDesiredState,
  readDesiredState,
  requestRestart,
  resumeStarts,
  setDesiredRunning,
  setDesiredStopped,
  startsPaused,
} from '../src/desired-state.js';
import { decide, type Memory, type Snapshot } from '../src/guardian/brain.js';
import { packageFingerprint, packageVersion } from '../src/guardian/fingerprint.js';
import { packagePaths } from '../src/guardian/paths.js';
import { runRollback, startRollback } from '../src/guardian/rollback.js';
import { safeInstallPackage } from '../src/install-core.js';
import { hostPipe, liveHosts, writeHostInfo } from '../src/session-host/protocol.js';
import { Supervisor, type SupervisorDeps } from '../src/supervisor.js';

const dirs: string[] = [];
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(path.join(os.tmpdir(), 'pa-keepchats-'));
  dirs.push(d);
  return d;
};
const disk = (home: string) =>
  JSON.parse(readFileSync(desiredStateFile(home), 'utf8')) as Record<string, unknown>;

// What older versions do with desired-state.json, as they shipped (see the tags):
/** pc-agent-3.17.1 (and 3.16) host-main.ts deliberatelyStopped: a host ends its chats when true. */
const host317Ends = (d: Record<string, unknown>) => d['state'] === 'stopped';
/** pc-agent-3.18.1-rc3 host-main.ts. */
const host318Ends = (d: Record<string, unknown>) =>
  d['state'] === 'stopped' && !(d['keepChats'] && d['reason'] === 'user_stop');
/** pc-agent-3.18.1-rc3 (and 3.17.1) readDesiredState: an unknown state is read as running. */
const runtime318Reads = (d: Record<string, unknown>) =>
  d['state'] === 'running' || d['state'] === 'stopped' ? d['state'] : 'running';

describe('desired state: a stop that keeps chats', () => {
  it('is written as its own state, and read back as a user stop that keeps chats', () => {
    const home = tmp();
    setDesiredStopped(home, 'user_stop', { keepChats: true });
    expect(disk(home)).toMatchObject({ state: KEEP_CHATS_STATE, reason: 'user_stop', keepChats: true });
    const d = readDesiredState(home);
    expect(d).toMatchObject({ state: 'stopped', reason: 'user_stop', keepChats: true });
    expect(keepsChats(d)).toBe(true);
    // Hosts of every version keep their chats.
    expect(host317Ends(disk(home))).toBe(false);
    expect(host318Ends(disk(home))).toBe(false);
  });

  it('every other stop is plain "stopped": hosts of every version end their chats', () => {
    for (const [reason, keep] of [
      ['user_stop', false], // Stop All, `pocket-agent stop`
      ['disconnect', true], // keepChats is ignored for anything but a user stop
      ['uninstall', true],
      ['revoked', true],
    ] as const) {
      const home = tmp();
      setDesiredStopped(home, reason, { keepChats: keep });
      expect(disk(home)).toMatchObject({ state: 'stopped', reason });
      expect(disk(home)['keepChats']).toBeUndefined();
      expect(keepsChats(readDesiredState(home))).toBe(false);
      expect(host317Ends(disk(home))).toBe(true);
      expect(host318Ends(disk(home))).toBe(true);
    }
  });

  it('the 3.18.x form (stopped + keepChats) is still read as a keep-chats stop', () => {
    const home = tmp();
    writeFileSync(
      desiredStateFile(home),
      JSON.stringify({ state: 'stopped', reason: 'user_stop', keepChats: true, at: '' }),
    );
    expect(readDesiredState(home)).toMatchObject({ state: 'stopped', keepChats: true });
    expect(keepsChats(readDesiredState(home))).toBe(true);
  });

  it('start and restart replace it; pausing and resuming starts keep it as it is on disk', () => {
    const home = tmp();
    setDesiredStopped(home, 'user_stop', { keepChats: true });
    pauseStarts(home, 60_000);
    expect(disk(home)).toMatchObject({ state: KEEP_CHATS_STATE });
    expect(startsPaused(readDesiredState(home))).toBe(true);
    resumeStarts(home);
    expect(disk(home)).toMatchObject({ state: KEEP_CHATS_STATE });
    expect(disk(home)['pauseUntil']).toBeUndefined();
    setDesiredRunning(home, 'start');
    expect(disk(home)).toMatchObject({ state: 'running', reason: 'start' });
    setDesiredStopped(home, 'user_stop', { keepChats: true });
    requestRestart(home);
    expect(disk(home)).toMatchObject({ state: 'running', reason: 'restart' });
  });

  it('an unknown or broken file is still read as running (as before)', () => {
    const home = tmp();
    writeFileSync(desiredStateFile(home), JSON.stringify({ state: 'whatever' }));
    expect(readDesiredState(home).state).toBe('running');
    writeFileSync(desiredStateFile(home), '{');
    expect(readDesiredState(home).state).toBe('running');
    expect(rawDesiredState(home)).toBeNull();
  });
});

describe('the way back to an older runtime', () => {
  it('an older runtime would read the new state as running: forOlderRuntime writes the 3.18 form', () => {
    const home = tmp();
    setDesiredStopped(home, 'user_stop', { keepChats: true });
    expect(runtime318Reads(disk(home))).toBe('running'); // why it is needed
    expect(forOlderRuntime(home)).toBe(true);
    expect(disk(home)).toMatchObject({ state: 'stopped', reason: 'user_stop', keepChats: true });
    expect(runtime318Reads(disk(home))).toBe('stopped');
    expect(host318Ends(disk(home))).toBe(false); // 3.18 hosts still keep their chats
    expect(readDesiredState(home)).toMatchObject({ state: 'stopped', keepChats: true });
    // Then pausing / resuming starts (an update, the rollback itself) keeps that form.
    pauseStarts(home, 60_000);
    resumeStarts(home);
    expect(disk(home)['state']).toBe('stopped');
    // Nothing to do for anything else.
    expect(forOlderRuntime(home)).toBe(false);
    setDesiredRunning(home);
    expect(forOlderRuntime(home)).toBe(false);
    expect(disk(home)['state']).toBe('running');
  });

  it('packageKnowsKeepChatsState: only a package whose bundles carry the value', () => {
    const dir = tmp();
    mkdirSync(path.join(dir, 'dist'), { recursive: true });
    for (const f of ['cli.js', 'supervisor.js'])
      writeFileSync(path.join(dir, 'dist', f), `x="${KEEP_CHATS_STATE}"`);
    expect(packageKnowsKeepChatsState(dir)).toBe(false); // guardian.js missing
    writeFileSync(path.join(dir, 'dist', 'guardian.js'), `x="${KEEP_CHATS_STATE}"`);
    expect(packageKnowsKeepChatsState(dir)).toBe(true);
    writeFileSync(path.join(dir, 'dist', 'supervisor.js'), 'x="stopped"');
    expect(packageKnowsKeepChatsState(dir)).toBe(false);
    expect(packageKnowsKeepChatsState(path.join(dir, 'nope'))).toBe(false);
  });

  /** A fake install: package.json + dist/cli.js that prints its version (+ the other bundles). */
  function pkg(dir: string, version: string, knows: boolean) {
    mkdirSync(path.join(dir, 'dist'), { recursive: true });
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: '@mrcodium/pocket-agent', version }),
    );
    const mark = knows ? `/* ${KEEP_CHATS_STATE} */` : '';
    writeFileSync(path.join(dir, 'dist', 'cli.js'), `${mark}console.log(${JSON.stringify(version)});`);
    for (const f of ['supervisor.js', 'guardian.js']) writeFileSync(path.join(dir, 'dist', f), mark);
  }
  async function rollbackWith(targetKnows: boolean) {
    const root = tmp();
    const home = path.join(root, 'home');
    const prefix = path.join(root, 'npm');
    mkdirSync(home, { recursive: true });
    const p = packagePaths(prefix);
    pkg(p.pkgDir, '3.18.3', true);
    pkg(p.previous, '3.18.2', targetKnows);
    setDesiredStopped(home, 'user_stop', { keepChats: true });
    const logs: string[] = [];
    const deps = {
      home,
      prefix,
      nodePath: process.execPath,
      log: (m: string) => void logs.push(m),
      waitMs: 2_000,
    };
    const to = { dir: p.previous, version: '3.18.2', fingerprint: packageFingerprint(p.previous)! };
    const r = await runRollback(deps, startRollback(deps, '3.18.3', to));
    expect(r).toMatchObject({ ok: true, version: '3.18.2' });
    expect(packageVersion(p.pkgDir)).toBe('3.18.2');
    return { home, logs };
  }

  it('Guardian rollback to a version that does not read it: written in the older form first', async () => {
    const { home, logs } = await rollbackWith(false);
    expect(disk(home)).toMatchObject({ state: 'stopped', reason: 'user_stop', keepChats: true });
    expect(disk(home)['pauseUntil']).toBeUndefined();
    expect(runtime318Reads(disk(home))).toBe('stopped');
    expect(logs.some((l) => l.includes('the stop (chats kept) is recorded as 3.18.2 reads it'))).toBe(true);
  });

  it('Guardian rollback to a version that reads it: left as it is (older hosts keep their chats)', async () => {
    const { home } = await rollbackWith(true);
    expect(disk(home)).toMatchObject({ state: KEEP_CHATS_STATE });
    expect(disk(home)['pauseUntil']).toBeUndefined();
  });

  it('an install (pocket-agent update, Guardian reinstall/update): written in the older form before npm runs', async () => {
    const root = tmp();
    const home = path.join(root, 'home');
    const prefix = path.join(root, 'npm');
    mkdirSync(home, { recursive: true });
    const { pkgDir } = packagePaths(prefix);
    pkg(pkgDir, '3.18.2', true);
    setDesiredStopped(home, 'user_stop', { keepChats: true });
    let seenAtInstall: Record<string, unknown> | null = null;
    const r = await safeInstallPackage({
      home,
      prefix,
      nodePath: process.execPath,
      spec: 'whatever.tgz',
      expectVersion: '3.18.1',
      log: () => undefined,
      npmInstall: async () => {
        seenAtInstall = disk(home);
        pkg(pkgDir, '3.18.1', false); // an older runtime, e.g. a reinstall of the version before
        return 0;
      },
    });
    expect(r).toMatchObject({ ok: true, version: '3.18.1' });
    expect(seenAtInstall).toMatchObject({ state: 'stopped', keepChats: true });
    expect(runtime318Reads(disk(home))).toBe('stopped');
    expect(readDesiredState(home)).toMatchObject({ state: 'stopped', keepChats: true });
  });
});

describe('every reader takes it for stopped', () => {
  /** A world the supervisor reconciles against; its desired state is the real file. */
  function supervisorOn(home: string) {
    const spawned: number[] = [];
    const deps: SupervisorDeps = {
      now: () => 1_000_000,
      log: () => undefined,
      agentLock: async () => ({ state: 'free' }),
      paired: () => true,
      desired: () => readDesiredState(home),
      spawnAgent: async () => (spawned.push(1), 1),
      requestShutdown: async () => true,
      killTree: async () => undefined,
      hungAgentPid: async () => null,
      handledRestart: { get: () => null, set: () => undefined },
    };
    return { s: new Supervisor(deps), spawned };
  }

  it('supervisor: never starts the agent, also with the 3.18 form; starts it once started', async () => {
    const home = tmp();
    const { s, spawned } = supervisorOn(home);
    setDesiredStopped(home, 'user_stop', { keepChats: true });
    expect(await s.tick()).toBe('stopped');
    forOlderRuntime(home);
    expect(await s.tick()).toBe('stopped');
    expect(spawned).toEqual([]);
    setDesiredRunning(home, 'start');
    expect(await s.tick()).toBe('started');
  });

  it('Guardian brain (the snapshot main.ts builds): stopped on purpose, nothing started or repaired', () => {
    const home = tmp();
    setDesiredStopped(home, 'user_stop', { keepChats: true });
    const d = readDesiredState(home);
    const snap: Snapshot = {
      now: 1_000_000_000,
      intent: { supervision: 'on', guardian: 'on' },
      desired: { state: d.state, ...(d.reason ? { reason: d.reason } : {}) },
      paired: true,
      agent: { state: 'free' },
      supervisor: { state: 'free' },
      supervisorTask: { installed: true, status: 'Ready' },
      supervisorScriptOk: true,
      installed: { exists: true, version: '3.18.2', fingerprint: 'fp' },
      backups: [],
      updateRunning: false,
      updateLocked: false,
      recoveryPending: false,
    };
    const mem: Memory = { starts: [], bad: [] };
    const r = decide(mem, snap);
    expect(r.condition).toBe('stopped-on-purpose');
    expect(r.actions).toEqual([]);
  });

  it('pocket-agent status --json reports it as stopped (chats kept)', async () => {
    const home = tmp();
    setDesiredStopped(home, 'user_stop', { keepChats: true });
    const tsx = path.join(import.meta.dirname, '..', 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const cli = path.join(import.meta.dirname, '..', 'src', 'cli.ts');
    const env: NodeJS.ProcessEnv = { ...process.env, POCKET_AGENT_HOME: home };
    for (const k of ['POCKET_AGENT_MANAGED_SESSION', 'POCKET_AGENT_RUNTIME_PID', 'POCKET_AGENT_SHELL_OWNER'])
      delete env[k];
    const out = await new Promise<string>((resolve, reject) =>
      execFile(
        process.execPath,
        [tsx, cli, 'status', '--json'],
        { env, windowsHide: true, timeout: 60_000 },
        (e, so) => (e ? reject(e) : resolve(so)),
      ),
    );
    const j = JSON.parse(out.trim().split('\n').at(-1)!) as Record<string, unknown>;
    expect(j['desired']).toEqual({ state: 'stopped', reason: 'user_stop', keepChats: true });
    expect(j['running']).toBe(false);
  }, 90_000);

  it.runIf(process.platform === 'win32')(
    'recover-live.ps1: stopped on purpose, nothing started or put back',
    async () => {
      const root = tmp();
      const home = path.join(root, 'home');
      const prefix = path.join(root, 'npm');
      mkdirSync(home, { recursive: true });
      setDesiredStopped(home, 'user_stop', { keepChats: true });
      const script = path.join(import.meta.dirname, '..', 'scripts', 'recover-live.ps1');
      const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script];
      args.push('-AgentHome', home, '-Prefix', prefix, '-RunName', `PocketAgentTest${process.pid}`);
      await new Promise<void>((resolve) =>
        execFile('powershell.exe', args, { windowsHide: true, timeout: 60_000 }, () => resolve()),
      );
      const log = readFileSync(path.join(home, 'deploy.log'), 'utf8');
      expect(log).toContain(
        'Pocket Agent is stopped on purpose (stopped-keep-chats, user_stop); nothing to do',
      );
      expect(log).not.toContain('started the agent');
      expect(disk(home)).toMatchObject({ state: KEEP_CHATS_STATE });
    },
    90_000,
  );
});

describe('session hosts counted by the Guardian', () => {
  it('only live ones: process alive and pipe held, not leftover info files', async () => {
    const home = tmp();
    const info = (name: string, pid: number) => ({
      name,
      pipe: hostPipe(home, name),
      token: 't',
      pid,
      childPid: null,
      version: '3.17.1',
      startedAt: '',
    });
    // A leftover of a crashed host (its pid is gone).
    const gone = spawn(process.execPath, ['-e', '0']);
    await new Promise((r) => gone.on('exit', r));
    writeHostInfo(home, info('codex-dead', gone.pid!));
    // A live process that holds no pipe (a reused pid).
    writeHostInfo(home, info('claude-nopipe', process.pid));
    // A live one: this process holds its pipe.
    const server = net.createServer((s) => s.on('error', () => undefined));
    await new Promise<void>((r) => server.listen(hostPipe(home, 'claude-live'), r));
    cleanups.push(() => new Promise((r) => server.close(r)));
    writeHostInfo(home, info('claude-live', process.pid));
    const live = await liveHosts(home);
    expect(live.map((h) => h.name)).toEqual(['claude-live']);
    expect(existsSync(path.join(home, 'hosts', 'codex-dead.json'))).toBe(true); // only counted, never removed
  });
});
