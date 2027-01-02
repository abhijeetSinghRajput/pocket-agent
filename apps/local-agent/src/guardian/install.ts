import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { queryLock, type LockState } from '../instance-lock.js';
import { readIntent, setIntent } from '../intent.js';
import { killTree, processTable } from '../proc.js';
import { ScheduledTask, taskName, windowsSupervisorAction, type Run } from '../scheduled-task.js';
import { supervisorScript } from '../supervisor-config.js';
import { readGuardianConfig, type GuardianConfig } from './config.js';
import { guardianRegisteredFile } from './identity.js';
import { guardianConfigFile, guardianDir, guardianSlotDir, guardianTaskName } from './paths.js';
import { checkTaskAction, taskProgram, taskTrust } from './trust.js';

export interface GuardianInstallContext {
  home: string;
  defaultHome: string;
  /** The runtime's cli.js (its dist/ holds guardian.js and supervisor.js to copy out). */
  cliPath: string;
  nodePath: string;
  userId: string;
  version: string;
  /** Where the Guardian reports health (the API this PC is paired with). */
  apiUrl?: string;
  run?: Run;
  systemRoot?: string;
  /** Tests only: the platform (the native Guardian is Windows-only for now). */
  platform?: NodeJS.Platform;
  /** Which Guardian to run (default 'node'). 'go' needs `goBinary` and Windows. */
  impl?: 'node' | 'go';
  /** The native Guardian to install (impl 'go'): a guardian.exe built from apps/guardian-go. */
  goBinary?: string;
  /** How long a started native Guardian has to take its lock before the Node one is put back. */
  confirmMs?: number;
  /** Tests only: the process and lock effects. */
  deps?: Partial<GuardianInstallDeps>;
}

/** What installGuardian does to processes (real ones by default; fakes in tests). */
export interface GuardianInstallDeps {
  queryLock: (home: string, role: 'guardian') => Promise<LockState>;
  killTree: (pid: number) => Promise<void>;
  processTable: () => Promise<Array<{ pid: number; cmd: string }>>;
  runBinary: (file: string, args: string[], timeoutMs: number) => Promise<{ code: number; out: string }>;
  sleep: (ms: number) => Promise<void>;
}

const realDeps: GuardianInstallDeps = {
  queryLock: (home, role) => queryLock(home, role),
  killTree: (pid) => killTree(pid),
  processTable: () => processTable(),
  runBinary: (file, args, timeoutMs) =>
    new Promise((resolve) =>
      execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (e, stdout, stderr) =>
        resolve({
          code: e ? (typeof e.code === 'number' ? e.code : 1) : 0,
          out: `${String(stdout ?? '')}${String(stderr ?? '')}`.trim(),
        }),
      ),
    ),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** The native Guardian's place: slot-b, so slot-a keeps the Node Guardian for a switch back. */
export const nativeGuardianPath = (home: string) => path.join(guardianSlotDir(home, 'b'), 'guardian.exe');

/** The native Guardian task's action: the binary itself with exactly `--home <home>` (trust.ts). */
export const nativeGuardianAction = (home: string) => ({ command: nativeGuardianPath(home), args: ['--home', home] });

const sha256File = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** The Go binary answers, and passes its own self-test against this home (it changes no state). */
async function checkNativeBinary(file: string, home: string, deps: GuardianInstallDeps): Promise<string> {
  if (!existsSync(file)) throw new Error(`No Go Guardian at ${file}.`);
  if (!/\.exe$/i.test(file)) throw new Error('The Go Guardian must be a guardian.exe built from apps/guardian-go.');
  const v = await deps.runBinary(file, ['--version'], 15_000);
  const version = v.out.split(/\r?\n/)[0]?.trim() ?? '';
  if (v.code !== 0 || !/^\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(version))
    throw new Error(`The Go Guardian did not report a version (${v.out.slice(0, 200) || `exit ${v.code}`}).`);
  const t = await deps.runBinary(file, ['--self-test', '--home', home], 60_000);
  if (t.code !== 0)
    throw new Error(`The Go Guardian failed its self-test; nothing was changed.\n${t.out.slice(0, 1500)}`);
  return version;
}

/** Replaces a file a process just let go of (Windows keeps a running exe locked for a moment). */
async function renameRetrying(from: string, to: string, deps: GuardianInstallDeps): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (e) {
      if (i >= 20) throw e;
      await deps.sleep(250);
    }
  }
}

/** The npm prefix a cli.js belongs to (<prefix>/node_modules/@mrcodium/pocket-agent/dist/cli.js). */
export function prefixOf(cliPath: string): string {
  return path.resolve(path.dirname(cliPath), '..', '..', '..', '..');
}

function copyAtomic(from: string, to: string): void {
  mkdirSync(path.dirname(to), { recursive: true });
  copyFileSync(from, `${to}.tmp`);
  renameSync(`${to}.tmp`, to);
}

/** The Guardian task's action: a windowless console host → node → the Guardian's own copy. */
export function guardianAction(
  nodePath: string,
  script: string,
  home: string,
  systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows',
) {
  const conhost = `${systemRoot.replace(/[\\/]+$/, '')}\\System32\\conhost.exe`;
  return { command: conhost, args: ['--headless', nodePath, script, '--home', home] };
}

/**
 * Turns the Guardian on: copies its code (and a known-good supervisor) out of the package into its
 * own slot, writes what it watches, registers its task and starts it. Never needs administrator
 * rights. Records the choice (intent), and the current supervision choice if none was recorded.
 */
export async function installGuardian(ctx: GuardianInstallContext): Promise<GuardianConfig> {
  const deps: GuardianInstallDeps = { ...realDeps, ...ctx.deps };
  const impl = ctx.impl ?? 'node';
  const dist = path.dirname(ctx.cliPath);
  const bundle = path.join(dist, 'guardian.js');
  if (!existsSync(bundle))
    throw new Error('This version of Pocket Agent has no Guardian (guardian.js missing).');
  // The native Guardian is checked before anything changes: a bad binary leaves all as it was.
  let native: GuardianConfig['native'];
  if (impl === 'go') {
    if ((ctx.platform ?? process.platform) !== 'win32') throw new Error('The Go Guardian is for Windows for now.');
    if (!ctx.goBinary) throw new Error('Use: pocket-agent guardian on --impl go --binary <path to guardian.exe>');
    const from = path.resolve(ctx.goBinary);
    const version = await checkNativeBinary(from, ctx.home, deps);
    const staged = `${nativeGuardianPath(ctx.home)}.new`;
    mkdirSync(path.dirname(staged), { recursive: true });
    copyFileSync(from, staged);
    const sha256 = sha256File(staged);
    if (sha256 !== sha256File(from)) throw new Error('The Go Guardian changed while it was copied; nothing was changed.');
    native = { path: nativeGuardianPath(ctx.home), sha256, version };
  }
  const previous = readGuardianConfig(ctx.home);
  const slot = 'a' as const;
  const dir = guardianSlotDir(ctx.home, slot);
  const target = path.join(dir, 'guardian.js');
  const changed = !existsSync(target) || !readFileSync(target).equals(readFileSync(bundle));
  copyAtomic(bundle, target);
  if (existsSync(path.join(dist, 'supervisor.js')))
    copyAtomic(path.join(dist, 'supervisor.js'), path.join(dir, 'supervisor.js'));
  const supTask = taskName(ctx.home, ctx.defaultHome);
  const gTask = guardianTaskName(ctx.home, ctx.defaultHome);
  const nodeAction = guardianAction(ctx.nodePath, path.join(dir, 'guardian.js'), ctx.home, ctx.systemRoot);
  const gAction = impl === 'go' ? nativeGuardianAction(ctx.home) : nodeAction;
  const cfg: GuardianConfig = {
    schema: 1,
    slot,
    version: ctx.version,
    home: ctx.home,
    nodePath: ctx.nodePath,
    prefix: prefixOf(ctx.cliPath),
    userId: ctx.userId,
    supervisorTask: supTask,
    guardianTask: gTask,
    guardianAction: gAction,
    ...(ctx.apiUrl ? { endpoints: [ctx.apiUrl] } : {}),
    supervisorAction: windowsSupervisorAction(
      ctx.nodePath,
      supervisorScript(ctx.home),
      ctx.home,
      ctx.defaultHome,
      ctx.systemRoot,
    ),
    impl,
    ...(native ? { native } : {}),
  };
  // The native task is a security boundary (the supervisor restores it): only a shape trust.ts accepts.
  if (impl === 'go') {
    const ok = checkTaskAction(cfg.guardianAction, taskTrust(cfg));
    if (!ok.ok) {
      rmSync(`${nativeGuardianPath(ctx.home)}.new`, { force: true });
      throw new Error(`The Go Guardian's task would be refused (${ok.reason}); nothing was changed.`);
    }
  }
  writeConfig(ctx.home, cfg);
  // The supervision choice as it stands now, if it was never recorded (installs before intents).
  if (!readIntent(ctx.home).supervision) {
    const sup = await new ScheduledTask(supTask, ctx.run).status();
    setIntent(ctx.home, { supervision: sup.installed ? 'on' : 'off' });
  }
  setIntent(ctx.home, { guardian: 'on' });
  const task = new ScheduledTask(gTask, ctx.run);
  const register = (action: { command: string; args: string[] }) =>
    task.install({
      userId: ctx.userId,
      command: action.command,
      args: action.args,
      description: 'Pocket Agent Guardian: keeps Pocket Agent recoverable',
    });
  const stopRunning = async () => {
    const l = await deps.queryLock(ctx.home, 'guardian');
    if (l.state === 'held') await deps.killTree(l.info.pid).catch(() => undefined);
  };
  await register(gAction);
  // Other code, or the other kind of Guardian: the running one (the task won't start a second) stops first.
  if (changed || impl === 'go' || (previous?.impl ?? 'node') !== impl) await stopRunning();
  if (impl === 'node') {
    // Back on the Node Guardian: a native binary left in slot-b is not run by anything any more.
    await task.runNow();
    return cfg;
  }
  // The Go Guardian: its binary goes in place once nothing runs it, then it must take its lock.
  // If it does not, the Node Guardian (still in slot-a) is put back: never a PC without one.
  const fallback = async (why: string): Promise<never> => {
    const back: GuardianConfig = { ...cfg, guardianAction: nodeAction, impl: 'node' };
    delete back.native;
    writeConfig(ctx.home, back);
    await register(nodeAction);
    await stopRunning();
    await task.runNow();
    throw new Error(`${why}; the Node Guardian is back on.`);
  };
  try {
    await renameRetrying(`${nativeGuardianPath(ctx.home)}.new`, nativeGuardianPath(ctx.home), deps);
  } catch (e) {
    return fallback(`The Go Guardian could not be put in place (${(e as Error).message})`);
  }
  await task.runNow();
  const until = Date.now() + (ctx.confirmMs ?? 30_000);
  const exe = nativeGuardianPath(ctx.home).toLowerCase();
  for (;;) {
    const l = await deps.queryLock(ctx.home, 'guardian');
    if (l.state === 'held') {
      const row = (await deps.processTable()).find((r) => r.pid === l.info.pid);
      if (row?.cmd.toLowerCase().includes(exe)) return cfg;
    }
    if (Date.now() >= until) break;
    await deps.sleep(1000);
  }
  return fallback(`The Go Guardian did not take its lock within ${Math.round((ctx.confirmMs ?? 30_000) / 1000)} s`);
}

function writeConfig(home: string, cfg: GuardianConfig): void {
  mkdirSync(guardianDir(home), { recursive: true });
  writeFileSync(`${guardianConfigFile(home)}.tmp`, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  renameSync(`${guardianConfigFile(home)}.tmp`, guardianConfigFile(home));
}

/** Turns the Guardian off: the choice is recorded first, so nothing puts it back. */
export async function removeGuardian(home: string, defaultHome: string, run?: Run): Promise<boolean> {
  setIntent(home, { guardian: 'off' });
  // Its key is removed from the API too (by the caller): it must be registered again when turned on.
  rmSync(guardianRegisteredFile(home), { force: true });
  // The task's removal failing is reported (it used to be swallowed: `guardian off` said "off" while
  // the task stayed, 2 Jan 2027). The rest still happens first: the intent is off (a Guardian that
  // starts reads it and exits at once), its key file is gone, and the running one is stopped.
  let failure: unknown;
  const removed = await new ScheduledTask(guardianTaskName(home, defaultHome), run).remove().catch((e: unknown) => {
    failure = e;
    return false;
  });
  const l = await queryLock(home, 'guardian');
  if (l.state === 'held') await killTree(l.info.pid).catch(() => undefined);
  if (failure) throw failure;
  return removed;
}

/** Removes its files too (disconnect, uninstall). */
export async function uninstallGuardian(home: string, defaultHome: string, run?: Run): Promise<boolean> {
  const removed = await removeGuardian(home, defaultHome, run);
  rmSync(guardianDir(home), { recursive: true, force: true });
  return removed;
}

export async function guardianStatus(
  home: string,
  defaultHome: string,
  run?: Run,
): Promise<{
  intent: 'on' | 'off' | undefined;
  task: { installed: boolean; status?: string };
  process: LockState;
  config: GuardianConfig | null;
}> {
  return {
    intent: readIntent(home).guardian,
    task: await new ScheduledTask(guardianTaskName(home, defaultHome), run).status(),
    process: await queryLock(home, 'guardian'),
    config: readGuardianConfig(home),
  };
}

/**
 * The supervisor's half of the mutual watch: if the user turned the Guardian on and its task is
 * gone (deleted by accident, a cleanup tool), put the task back and start it. Never its code,
 * never its process, and never when the Guardian was turned off.
 */
export async function ensureGuardianTask(
  home: string,
  run?: Run,
): Promise<'ok' | 'off' | 'restored' | 'no-config' | 'refused'> {
  if (readIntent(home).guardian !== 'on') return 'off';
  const cfg = readGuardianConfig(home);
  if (!cfg || !existsSync(taskProgram(cfg.guardianAction) ?? '')) return 'no-config';
  const task = new ScheduledTask(cfg.guardianTask, run);
  if ((await task.status()).installed) return 'ok';
  // Only an action the Guardian itself would write: a tampered guardian.json registers nothing.
  if (!checkTaskAction(cfg.guardianAction, taskTrust(cfg)).ok) return 'refused';
  await task.install({
    userId: cfg.userId,
    command: cfg.guardianAction.command,
    args: cfg.guardianAction.args,
    description: 'Pocket Agent Guardian: keeps Pocket Agent recoverable',
  });
  await task.runNow();
  return 'restored';
}
