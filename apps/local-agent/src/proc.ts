import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

/** Small, dependency-free process queries used by stop/restart/supervision. */

export interface ProcRow {
  pid: number;
  ppid: number;
  cmd: string;
}

const run = (cmd: string, args: string[], timeoutMs = 15_000) =>
  new Promise<string>((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (_e, out) =>
      resolve(String(out ?? '')),
    );
  });

/** Every process with its parent and command line (best effort; empty on failure). */
export async function processTable(platform = process.platform): Promise<ProcRow[]> {
  if (platform === 'win32') {
    const out = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress',
    ]);
    try {
      const rows = JSON.parse(out) as Array<{
        ProcessId: number;
        ParentProcessId: number;
        CommandLine: string | null;
      }>;
      return (Array.isArray(rows) ? rows : [rows]).map((r) => ({
        pid: r.ProcessId,
        ppid: r.ParentProcessId,
        cmd: r.CommandLine ?? '',
      }));
    } catch {
      return [];
    }
  }
  if (platform === 'linux') {
    const rows: ProcRow[] = [];
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        // pid (comm) state ppid …; comm may contain spaces/parens: split after the last ')'.
        const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
        const cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').join(' ').trim();
        rows.push({ pid: Number(name), ppid, cmd });
      } catch {
        /* exited meanwhile */
      }
    }
    return rows;
  }
  const out = await run('ps', ['-axo', 'pid=,ppid=,command=']);
  return out
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3]! }));
}

/** The chain of parents of `pid` (nearest first), from a process table. */
export function ancestors(table: ProcRow[], pid: number, max = 64): number[] {
  const byPid = new Map(table.map((r) => [r.pid, r]));
  const out: number[] = [];
  let cur = byPid.get(pid);
  while (cur && out.length < max) {
    if (!cur.ppid || cur.ppid === cur.pid || out.includes(cur.ppid)) break;
    out.push(cur.ppid);
    cur = byPid.get(cur.ppid);
  }
  return out;
}

/** True when `cmd` is this agent's own long-running process (`… cli.js start`, not `--background`). */
export function looksLikeAgent(cmd: string): boolean {
  return /cli\.(js|ts)["']?\s+start(\s|$)/.test(cmd) && !/--background/.test(cmd);
}

/** Kills a process and everything it started. */
export async function killTree(pid: number, platform = process.platform): Promise<void> {
  if (platform === 'win32') {
    await run('taskkill.exe', ['/PID', String(pid), '/T', '/F']);
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}
