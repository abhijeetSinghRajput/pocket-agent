// `pocket-agent guardian on --impl go`: installing the native (Go) Guardian, confirming it took
// its lock, falling back to the Node Guardian when it does not, and switching back.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readGuardianConfig } from '../src/guardian/config.js';
import {
  installGuardian,
  nativeGuardianAction,
  nativeGuardianPath,
  type GuardianInstallDeps,
} from '../src/guardian/install.js';
import { checkTaskAction, taskTrust } from '../src/guardian/trust.js';
import type { LockState } from '../src/instance-lock.js';
import { readIntent } from '../src/intent.js';
import type { Run } from '../src/scheduled-task.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = mkdtempSync(path.join(os.tmpdir(), p));
  dirs.push(d);
  return d;
};

/** A fake schtasks.exe recording what each task was created with. */
function schtasks() {
  const created: string[] = [];
  const calls: string[] = [];
  const run: Run = async (_cmd, args) => {
    calls.push(args[0]!);
    if (args[0] === '/Create') {
      const xml = readFileSync(args[args.indexOf('/XML') + 1]!, 'utf16le');
      created.push(/<Command>([^<]*)<\/Command>/.exec(xml)?.[1] ?? '?');
    }
    return { code: args[0] === '/Query' ? 1 : 0, stdout: '', stderr: '' };
  };
  return { run, created, calls };
}

/** A runtime package (dist/cli.js, guardian.js, supervisor.js) and a "guardian.exe" to install. */
function setup() {
  const home = tmp('pa-native-home-');
  const prefix = tmp('pa-native-prefix-');
  const dist = path.join(prefix, 'node_modules', '@mrcodium', 'pocket-agent', 'dist');
  mkdirSync(dist, { recursive: true });
  for (const f of ['cli.js', 'guardian.js', 'supervisor.js']) writeFileSync(path.join(dist, f), `// ${f}`);
  const bin = path.join(tmp('pa-native-bin-'), 'guardian.exe');
  writeFileSync(bin, 'MZ fake go guardian');
  return { home, cliPath: path.join(dist, 'cli.js'), bin };
}

/** Process effects: a Guardian holding its lock (pid 100, the Node one), and what kills it. */
function world(opts: { selfTest?: number; goStarts?: boolean } = {}) {
  let holder: { pid: number; cmd: string } | null = { pid: 100, cmd: 'conhost node guardian.js' };
  const killed: number[] = [];
  const ran: string[][] = [];
  const deps: Partial<GuardianInstallDeps> = {
    queryLock: async (): Promise<LockState> =>
      holder ? { state: 'held', info: { role: 'guardian', pid: holder.pid, version: '1.2.1', since: 0 } } : { state: 'free' },
    killTree: async (pid) => {
      killed.push(pid);
      if (holder?.pid === pid) holder = null;
    },
    processTable: async () => (holder ? [holder] : []),
    runBinary: async (file, args) => {
      ran.push([path.basename(file), ...args]);
      if (args[0] === '--version') return { code: 0, out: '1.2.1' };
      return { code: opts.selfTest ?? 0, out: opts.selfTest ? 'self-test: DPAPI: access denied' : 'ok' };
    },
    sleep: async () => undefined,
  };
  return {
    deps,
    killed,
    ran,
    /** What the task's "run now" starts. */
    start(home: string) {
      if (opts.goStarts === false) return;
      holder = { pid: 200, cmd: `"${nativeGuardianPath(home)}" --home ${home}` };
    },
  };
}

function ctx(s: ReturnType<typeof setup>, w: ReturnType<typeof world>, fake: ReturnType<typeof schtasks>, over = {}) {
  const run: Run = async (cmd, args) => {
    const r = await fake.run(cmd, args);
    if (args[0] === '/Run') {
      const last = fake.created.at(-1) ?? '';
      if (last.toLowerCase().endsWith('guardian.exe')) w.start(s.home);
    }
    return r;
  };
  return {
    home: s.home,
    defaultHome: s.home,
    cliPath: s.cliPath,
    nodePath: process.execPath,
    userId: 'PC\\me',
    version: '3.19.0-test',
    run,
    platform: 'win32' as const,
    deps: w.deps,
    confirmMs: 3000,
    ...over,
  };
}

describe('guardian on --impl go', () => {
  it('checks the binary, installs it in slot-b, registers the native task and confirms it took its lock', async () => {
    const s = setup();
    const w = world();
    const fake = schtasks();
    const cfg = await installGuardian(ctx(s, w, fake, { impl: 'go', goBinary: s.bin }));
    expect(w.ran).toEqual([
      ['guardian.exe', '--version'],
      ['guardian.exe', '--self-test', '--home', s.home],
    ]);
    expect(cfg.impl).toBe('go');
    expect(cfg.guardianAction).toEqual(nativeGuardianAction(s.home));
    expect(cfg.native).toMatchObject({ path: nativeGuardianPath(s.home), version: '1.2.1' });
    expect(cfg.native!.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(nativeGuardianPath(s.home), 'utf8')).toBe('MZ fake go guardian');
    expect(existsSync(`${nativeGuardianPath(s.home)}.new`)).toBe(false);
    // The task runs the binary itself (no conhost, no node); the Node Guardian was stopped first.
    expect(fake.created).toEqual([nativeGuardianPath(s.home)]);
    expect(w.killed).toEqual([100]);
    // A shape the supervisor will restore (ensureGuardianTask runs checkTaskAction on it).
    expect(checkTaskAction(cfg.guardianAction, taskTrust(cfg)).ok).toBe(true);
    // The Node Guardian stays in slot-a for a switch back.
    expect(existsSync(path.join(s.home, 'guardian', 'slot-a', 'guardian.js'))).toBe(true);
    expect(readGuardianConfig(s.home)).toMatchObject({ impl: 'go' });
    expect(readIntent(s.home).guardian).toBe('on');
  });

  it('a binary that fails its self-test changes nothing', async () => {
    const s = setup();
    const w = world({ selfTest: 1 });
    const fake = schtasks();
    await expect(installGuardian(ctx(s, w, fake, { impl: 'go', goBinary: s.bin }))).rejects.toThrow(
      /failed its self-test; nothing was changed[\s\S]*DPAPI/,
    );
    expect(fake.calls).toEqual([]);
    expect(w.killed).toEqual([]);
    expect(readGuardianConfig(s.home)).toBeNull();
    expect(existsSync(nativeGuardianPath(s.home))).toBe(false);
    expect(readIntent(s.home).guardian).toBeUndefined();
  });

  it('refuses a missing binary, a non-.exe, no --binary, and other platforms', async () => {
    const s = setup();
    const fake = schtasks();
    const base = ctx(s, world(), fake, { impl: 'go' });
    await expect(installGuardian({ ...base, goBinary: path.join(s.home, 'nope.exe') })).rejects.toThrow(/No Go Guardian/);
    const notExe = path.join(path.dirname(s.bin), 'guardian.sh');
    writeFileSync(notExe, '#!');
    await expect(installGuardian({ ...base, goBinary: notExe })).rejects.toThrow(/guardian\.exe/);
    await expect(installGuardian({ ...base })).rejects.toThrow(/--binary/);
    await expect(installGuardian({ ...base, goBinary: s.bin, platform: 'linux' })).rejects.toThrow(/Windows/);
    expect(fake.calls).toEqual([]);
  });

  it('puts the Node Guardian back when the Go one does not take its lock', async () => {
    const s = setup();
    const w = world({ goStarts: false });
    const fake = schtasks();
    await expect(installGuardian(ctx(s, w, fake, { impl: 'go', goBinary: s.bin }))).rejects.toThrow(
      /did not take its lock within 3 s; the Node Guardian is back on/,
    );
    const cfg = readGuardianConfig(s.home)!;
    expect(cfg.impl).toBe('node');
    expect(cfg.native).toBeUndefined();
    expect(cfg.guardianAction.command.toLowerCase()).toMatch(/conhost\.exe$/);
    // Registered native, then the Node task again, and started.
    expect(fake.created).toEqual([nativeGuardianPath(s.home), cfg.guardianAction.command]);
    expect(fake.calls.at(-1)).toBe('/Run');
    expect(readIntent(s.home).guardian).toBe('on');
  });

  it('a plain `guardian on` afterwards switches back to the Node Guardian (and stops the Go one)', async () => {
    const s = setup();
    const w = world();
    const fake = schtasks();
    await installGuardian(ctx(s, w, fake, { impl: 'go', goBinary: s.bin }));
    const back = await installGuardian(ctx(s, w, fake));
    expect(back.impl).toBe('node');
    expect(back.native).toBeUndefined();
    expect(back.guardianAction.command.toLowerCase()).toMatch(/conhost\.exe$/);
    expect(w.killed).toEqual([100, 200]); // the Node one for the switch, then the Go one
    expect(readGuardianConfig(s.home)).toMatchObject({ impl: 'node' });
  });

  it('re-installing the Go Guardian replaces the running binary only after it stopped', async () => {
    const s = setup();
    const w = world();
    const fake = schtasks();
    await installGuardian(ctx(s, w, fake, { impl: 'go', goBinary: s.bin }));
    writeFileSync(s.bin, 'MZ newer go guardian');
    const cfg = await installGuardian(ctx(s, w, fake, { impl: 'go', goBinary: s.bin }));
    expect(w.killed).toEqual([100, 200]);
    expect(readFileSync(nativeGuardianPath(s.home), 'utf8')).toBe('MZ newer go guardian');
    expect(cfg.native!.sha256).not.toBe('');
  });
});
