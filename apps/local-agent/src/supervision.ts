import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { readDesiredState } from './desired-state.js';
import { autostartCommandRegistered, autostartValueName, disableAutostart } from './autostart.js';
import { queryLock, type LockState } from './instance-lock.js';
import { defaultAgentHome as agentHome } from './paths.js';
import { isAlive, killTree } from './proc.js';
import {
  insideWsl,
  quoteArg,
  runFile,
  ScheduledTask,
  taskName,
  windowsSupervisorAction,
  wslSupervisorAction,
  wslWindowsTool,
  type Run,
  type TaskStatus,
} from './scheduled-task.js';
import { placeSupervisorScript, readSupervisorConfig, writeSupervisorConfig } from './supervisor-config.js';

/**
 * Setting up, checking and removing OS supervision of the agent (see supervisor.ts).
 * Windows: a per-user Task Scheduler task. WSL: a Windows task that runs the supervisor inside the
 * distro (systemd alone doesn't keep a WSL distro running). Other systems: not yet (P1).
 */
export interface SupervisionContext {
  home: string;
  cliPath: string;
  nodePath: string;
  version: string;
  /** Overrides for tests. */
  defaultHome?: string;
  run?: Run;
  env?: NodeJS.ProcessEnv;
}

export type SupervisionKind = 'windows' | 'wsl' | null;

export function supervisionKind(platform = process.platform): SupervisionKind {
  if (platform === 'win32') return 'windows';
  if (insideWsl(platform)) return 'wsl';
  return null;
}

const out = (cmd: string, args: string[]) =>
  new Promise<string>((resolve) =>
    execFile(cmd, args, { windowsHide: true, timeout: 15_000 }, (_e, stdout) =>
      resolve(String(stdout).trim()),
    ),
  );

/** Variables worth carrying from the user's shell into a WSL supervisor (systemd-less, minimal env). */
const WSL_ENV = ['PATH', 'HOME', 'USER', 'LANG', 'SHELL', 'NVM_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'];

function task(ctx: SupervisionContext, kind: Exclude<SupervisionKind, null>): ScheduledTask {
  const defaultHome = ctx.defaultHome ?? agentHome();
  const run = ctx.run ?? runFile;
  if (kind === 'windows') return new ScheduledTask(taskName(ctx.home, defaultHome), run);
  const distro = (ctx.env ?? process.env)['WSL_DISTRO_NAME'] ?? 'default';
  const same = path.posix.resolve(ctx.home) === path.posix.resolve(defaultHome);
  const suffix = same ? '' : ` ${createHash('sha256').update(ctx.home).digest('hex').slice(0, 8)}`;
  return new ScheduledTask(`Pocket Agent WSL ${distro}${suffix}`, run, wslWindowsTool('schtasks.exe'), (p) =>
    out('wslpath', ['-w', p]),
  );
}

async function windowsUser(kind: Exclude<SupervisionKind, null>): Promise<string> {
  const who = await out(kind === 'windows' ? 'whoami.exe' : wslWindowsTool('whoami.exe'), []);
  if (!who) throw new Error('Could not tell which Windows user this is (whoami).');
  return who;
}

export type InstallResult = 'installed' | 'updated' | 'unchanged';

/** Sets up (or refreshes) supervision. Idempotent. Never needs administrator rights. */
export async function installSupervision(ctx: SupervisionContext): Promise<InstallResult> {
  const kind = supervisionKind();
  if (!kind) throw new Error('Supervision is not supported on this system yet.');
  const env = ctx.env ?? process.env;
  const carried =
    kind === 'wsl' ? Object.fromEntries(WSL_ENV.filter((k) => env[k]).map((k) => [k, env[k]!])) : undefined;
  // Variables set for the agent before (by an earlier setup) stay unless replaced.
  const kept = carried ?? readSupervisorConfig(ctx.home)?.env;
  writeSupervisorConfig(ctx.home, {
    version: ctx.version,
    nodePath: ctx.nodePath,
    cliPath: ctx.cliPath,
    ...(kept ? { env: kept } : {}),
  });
  const { script } = placeSupervisorScript(ctx.home, ctx.cliPath);
  // A restart asked for before there was a supervisor was already done another way.
  const stateFile = path.join(ctx.home, 'supervisor-state.json');
  const pending = readDesiredState(ctx.home).restart?.id;
  if (pending && !existsSync(stateFile))
    writeFileSync(stateFile, JSON.stringify({ handledRestart: pending }));
  const defaultHome = ctx.defaultHome ?? agentHome();
  const action =
    kind === 'windows'
      ? windowsSupervisorAction(ctx.nodePath, script, ctx.home, defaultHome)
      : wslSupervisorAction(env['WSL_DISTRO_NAME'] ?? '', ctx.nodePath, script, ctx.home, defaultHome);
  const t = task(ctx, kind);
  const before = await t.status();
  const commandLine = `${action.command} ${action.args.map(quoteArg).join(' ')}`;
  if (before.installed && before.command === commandLine) return 'unchanged';
  await t.install({ userId: await windowsUser(kind), command: action.command, args: action.args });
  // The task replaces the older sign-in entry (one mechanism, never two).
  if (kind === 'windows') {
    await disableAutostart(undefined, autostartValueName(ctx.home, defaultHome)).catch(() => false);
  }
  return before.installed ? 'updated' : 'installed';
}

/** Removes the task and stops the supervisor (not the agent: callers stop that themselves). */
export async function removeSupervision(ctx: SupervisionContext): Promise<boolean> {
  const kind = supervisionKind();
  if (!kind) return false;
  const removed = await task(ctx, kind).remove();
  await stopSupervisor(ctx.home);
  return removed;
}

export async function stopSupervisor(home: string): Promise<void> {
  const s = await queryLock(home, 'supervisor');
  if (s.state !== 'held') return;
  await killTree(s.info.pid);
  const deadline = Date.now() + 5_000;
  while (isAlive(s.info.pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
}

export interface SupervisionStatus {
  kind: SupervisionKind;
  task: TaskStatus;
  supervisor: LockState;
}

export async function supervisionStatus(ctx: SupervisionContext): Promise<SupervisionStatus> {
  const kind = supervisionKind();
  if (!kind) return { kind, task: { installed: false }, supervisor: { state: 'free' } };
  return { kind, task: await task(ctx, kind).status(), supervisor: await queryLock(ctx.home, 'supervisor') };
}

/**
 * Makes sure the supervisor runs: asks Task Scheduler to start it (so it starts outside of
 * whoever asked: a chat, a terminal, a job object). Resolves true once it holds its lock.
 */
export async function ensureSupervisorRunning(ctx: SupervisionContext, waitMs = 15_000): Promise<boolean> {
  if ((await queryLock(ctx.home, 'supervisor')).state !== 'free') return true;
  const kind = supervisionKind();
  if (!kind) return false;
  const t = task(ctx, kind);
  if (!(await t.status()).installed) return false;
  await t.runNow();
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if ((await queryLock(ctx.home, 'supervisor')).state !== 'free') return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

/** The legacy sign-in entry (Run key) is set for this home: the user had start-at-sign-in on. */
export async function legacyAutostartOn(ctx: SupervisionContext): Promise<boolean> {
  if (supervisionKind() !== 'windows') return false;
  return !!(await autostartCommandRegistered(
    undefined,
    autostartValueName(ctx.home, ctx.defaultHome ?? agentHome()),
  ));
}
