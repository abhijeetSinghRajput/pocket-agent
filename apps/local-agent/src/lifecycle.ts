import { execFile } from 'node:child_process';
import { pidFileAgent, runningPid, spawnBackground, stopRunning, writePidFile } from './background.js';
import { requestRestart, setDesiredRunning, setDesiredStopped, type StopReason } from './desired-state.js';
import { queryLock } from './instance-lock.js';
import { ancestors, processTable } from './proc.js';
import {
  ensureSupervisorRunning,
  supervisionKind,
  supervisionStatus,
  type SupervisionContext,
} from './supervision.js';

/**
 * Starting, stopping and restarting the agent, the same way from every command (start, stop,
 * restart, connect, doctor, update): through the supervisor when this PC has one, so the agent is
 * always started by a process outside of whoever asked.
 */
export interface LifecycleContext {
  home: string;
  cliPath: string;
  nodePath: string;
  version: string;
}

const sctx = (ctx: LifecycleContext): SupervisionContext => ({
  home: ctx.home,
  cliPath: ctx.cliPath,
  nodePath: ctx.nodePath,
  version: ctx.version,
});

/** Markers every process the agent starts inherits (chats, their shells and tools). */
export const INSIDE_MARKERS = ['POCKET_AGENT_MANAGED_SESSION', 'POCKET_AGENT_RUNTIME_PID'] as const;

/**
 * True when this process runs inside something the running agent started: a chat (Claude Code,
 * Codex …), its shell, a tool it ran. Stopping or updating the agent from there ends the very
 * process that was going to finish the job (24 Dec 2026: `pocket-agent stop; … start` from a chat
 * left the PC offline). Checks the inherited markers, then the real process ancestry.
 */
export async function insidePocketAgent(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<boolean> {
  if (env['POCKET_AGENT_MANAGED_SESSION'] === '1' || env['POCKET_AGENT_RUNTIME_PID']) return true;
  const pid = await runningPid(home);
  if (!pid) return false;
  return ancestors(await processTable(), process.pid).includes(pid);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForAgent(home: string, notPid: number | null, ms: number): Promise<number | null> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const s = await queryLock(home, 'agent');
    if (s.state === 'held' && s.info.pid !== notPid) return s.info.pid;
    await sleep(300);
  }
  return null;
}

export type StartResult = {
  state: 'already' | 'started' | 'restarted';
  pid: number | null;
  via: 'supervisor' | 'direct';
};

/**
 * Makes the agent run (and keep running). `restart`: a running one is replaced. A running one of
 * another version than this CLI is replaced too (after an update).
 */
export async function startAgent(
  ctx: LifecycleContext,
  opts: { restart?: boolean; waitMs?: number } = {},
): Promise<StartResult> {
  const { home } = ctx;
  const waitMs = opts.waitMs ?? 45_000;
  const lock = await queryLock(home, 'agent');
  const current = lock.state === 'held' ? lock.info.pid : await runningPid(home);
  const otherVersion = lock.state === 'held' && lock.info.version !== ctx.version;
  // An agent from before the lock (an older version): stop it ourselves; it can't be told to.
  const legacy = lock.state === 'free' ? await pidFileAgent(home) : null;
  const restart = !!opts.restart || otherVersion || !!legacy;

  if (current && !restart) {
    setDesiredRunning(home, 'start');
    return { state: 'already', pid: current, via: 'direct' };
  }
  if (legacy) await stopRunning(home);
  if (restart && !legacy && current) requestRestart(home);
  else setDesiredRunning(home, restart ? 'restart' : 'start');

  const sup = await supervisionStatus(sctx(ctx)).catch(() => null);
  if (sup?.task.installed && (await ensureSupervisorRunning(sctx(ctx)))) {
    const pid = await waitForAgent(home, restart ? current : null, waitMs);
    return { state: current ? 'restarted' : 'started', pid, via: 'supervisor' };
  }

  // No supervision on this PC (not set up, or another OS): start it directly, detached.
  if (current) await stopRunning(home);
  const child = spawnBackground(home, ctx.cliPath, ctx.nodePath);
  await writePidFile(home, child);
  return { state: current ? 'restarted' : 'started', pid: child, via: 'direct' };
}

/** Deliberate stop: stays stopped (also after sign-in) until started again. */
export async function stopAgent(ctx: LifecycleContext, reason: StopReason): Promise<boolean> {
  setDesiredStopped(ctx.home, reason);
  return stopRunning(ctx.home);
}

export type RestartVia = 'supervisor' | 'task' | 'helper';

/**
 * Restarts the agent from anywhere, including from a chat the restart is about to end: this only
 * records the request and wakes something outside the asking process to carry it out.
 * - the supervisor (running, or started by Task Scheduler: outside any job object of the caller);
 * - without supervision: a helper process created through WMI on Windows (not a child of the
 *   caller, so not in its job), or a detached session leader elsewhere.
 */
export async function restartAgent(ctx: LifecycleContext): Promise<RestartVia> {
  requestRestart(ctx.home);
  if ((await queryLock(ctx.home, 'supervisor')).state !== 'free') return 'supervisor';
  const s = sctx(ctx);
  if (
    supervisionKind() &&
    (await supervisionStatus(s)).task.installed &&
    (await ensureSupervisorRunning(s, 5_000))
  )
    return 'task';
  await launchOutside(ctx, ['__restart-helper']);
  return 'helper';
}

/** Starts `node cli.js <args>` as a process that is not a descendant of this one. */
export async function launchOutside(ctx: LifecycleContext, args: string[]): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...process.env, POCKET_AGENT_HOME: ctx.home };
  for (const k of [...INSIDE_MARKERS, 'POCKET_AGENT_SHELL_OWNER', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID'])
    delete env[k];
  if (process.platform === 'win32') {
    const q = (a: string) => `"${a.replace(/"/g, '\\"')}"`;
    const commandLine = [ctx.nodePath, ctx.cliPath, ...args].map(q).join(' ');
    // WMI creates the process for us: its parent is the WMI service, not this process, so a job
    // object or tree kill around the caller can't take it down.
    const ps = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${commandLine.replace(/'/g, "''")}'; CurrentDirectory = '${ctx.home.replace(/'/g, "''")}' }; exit $r.ReturnValue`;
    await new Promise<void>((resolve, reject) =>
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', ps],
        { windowsHide: true, timeout: 30_000, env },
        (err) => (err ? reject(new Error(`could not start the restart helper: ${err.message}`)) : resolve()),
      ),
    );
    return;
  }
  const { spawn } = await import('node:child_process');
  const child = spawn(ctx.nodePath, [ctx.cliPath, ...args], {
    detached: true,
    stdio: 'ignore',
    env,
    cwd: ctx.home,
  });
  child.unref();
}

/** What `__restart-helper` does: stop the agent, start it again (no supervisor on this PC). */
export async function restartHelper(ctx: LifecycleContext): Promise<void> {
  await stopRunning(ctx.home, 20_000, true).catch(() => false);
  const child = spawnBackground(ctx.home, ctx.cliPath, ctx.nodePath);
  await writePidFile(ctx.home, child);
}
