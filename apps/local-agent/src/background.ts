import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { queryLock } from './instance-lock.js';
import { callLocalAgent } from './local-client.js';
import { isAlive, killTree, looksLikeAgent, processTable } from './proc.js';

/** The running agent writes its PID here so a second start doesn't fight it for the connection. */
export const pidFile = (home: string) => path.join(home, 'agent.pid');
/** Output of an agent started in the background (by `start --background` or at login). */
export const logFile = (home: string) => path.join(home, 'agent.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024;

export { isAlive };

/** The PID in agent.pid if that process is alive AND is an agent (`… cli.js start`), else null. */
export async function pidFileAgent(home: string): Promise<number | null> {
  const raw = await readFile(pidFile(home), 'utf8').catch(() => null);
  const pid = raw ? Number.parseInt(raw.trim(), 10) : NaN;
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !isAlive(pid)) return null;
  // PIDs are reused: a live PID proves nothing until its command line says it is the agent.
  const row = (await processTable()).find((r) => r.pid === pid);
  return row && looksLikeAgent(row.cmd) ? pid : null;
}

/**
 * PID of the running agent for this state directory, or null. The agent's OS lock says who runs
 * (and frees itself when that process dies); an agent from before the lock existed (an older
 * version still running) is recognised by agent.pid plus its command line, never by the PID alone.
 */
export async function runningPid(home: string): Promise<number | null> {
  const lock = await queryLock(home, 'agent');
  if (lock.state === 'held') return lock.info.pid === process.pid ? null : lock.info.pid;
  return pidFileAgent(home);
}

export async function writePidFile(home: string, pid = process.pid): Promise<void> {
  await writeFile(pidFile(home), String(pid), { mode: 0o600 });
}

/** Removes the PID file if it is ours. Synchronous, so it works from a process 'exit' handler. */
export function clearPidFileSync(home: string, pid = process.pid): void {
  try {
    if (Number.parseInt(readFileSync(pidFile(home), 'utf8').trim(), 10) === pid) rmSync(pidFile(home));
  } catch {
    /* no file */
  }
}

/** Starts `node <cli> start` detached with no window; output goes to agent.log. Returns its PID. */
export function spawnBackground(
  home: string,
  cliPath: string,
  nodePath = process.execPath,
  extra: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): number {
  const log = logFile(home);
  // Keep one previous log; never grow without bound.
  if (existsSync(log) && statSync(log).size > MAX_LOG_BYTES) renameSync(log, `${log}.1`);
  const fd = openSync(log, 'a');
  // The agent must not look like it runs inside one of its own chats (it may be started from one).
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra.env, POCKET_AGENT_BACKGROUND: '1' };
  for (const k of [
    'POCKET_AGENT_MANAGED_SESSION',
    'POCKET_AGENT_RUNTIME_PID',
    'POCKET_AGENT_SHELL_OWNER',
    'CODEX_THREAD_ID',
    'CODEX_SESSION_ID',
  ])
    delete env[k];
  try {
    const child = spawn(nodePath, [cliPath, 'start'], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      ...(extra.cwd ? { cwd: extra.cwd } : {}),
      env,
    });
    child.on('error', () => undefined);
    child.unref();
    if (!child.pid) throw new Error('could not start the agent process');
    return child.pid;
  } finally {
    closeSync(fd);
  }
}

/**
 * Stops a running agent. Resolves true if one was running and is now gone. Asks it to shut down
 * cleanly first (its local endpoint; on Windows a signal can only kill it outright), then forces
 * it and everything it started. Throws if it is still there.
 */
export async function stopRunning(
  home: string,
  timeoutMs = 20_000,
  /** A restart or update: chats in session hosts keep running for the next agent. */
  keepChats = false,
): Promise<boolean> {
  const pid = await runningPid(home);
  if (!pid) {
    await rm(pidFile(home), { force: true }).catch(() => undefined);
    return false;
  }
  const asked = await callLocalAgent(home, 'POST', '/shutdown', { keepChats })
    .then((r) => r.status >= 200 && r.status < 300)
    .catch(() => false);
  if (!asked) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
  const gone = async (ms: number) => {
    const deadline = Date.now() + ms;
    while (isAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    return !isAlive(pid);
  };
  if (!(await gone(timeoutMs))) {
    await killTree(pid);
    if (!(await gone(5_000))) throw new Error(`The agent (PID ${pid}) did not stop.`);
  }
  const recorded = await readFile(pidFile(home), 'utf8').catch(() => '');
  if (Number.parseInt(recorded.trim(), 10) === pid) await rm(pidFile(home), { force: true });
  return true;
}

/** True when running from npx's temporary cache, which can disappear (bad for hooks and auto-start). */
export function isEphemeralInstall(cliPath: string): boolean {
  return /[\\/]_npx[\\/]/.test(cliPath);
}
