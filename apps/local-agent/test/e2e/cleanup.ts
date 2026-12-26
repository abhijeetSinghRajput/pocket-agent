// Cleanup that touches only what one e2e run created. Every suite works in its own temp root
// (state folder, profile, npm prefix) and registers Task Scheduler tasks named after a hash of
// that state folder ("Pocket Agent <8 hex>", "Pocket Agent Guardian <8 hex>"). Other runs may be
// in progress on the same PC, and the user's live Pocket Agent ("Pocket Agent", "Pocket Agent
// Guardian", "Pocket Agent recovery") is never a candidate here:
//
//   1. the suite's own task names (from its own home) are removed;
//   2. as a safety net, among hashed task names only, a task is removed when its XML names this
//      run's root;
//   3. processes are ended only when their command line names this run's root (never this
//      process or its parent).
import { execFile } from 'node:child_process';
import { ScheduledTask } from '../../src/scheduled-task.js';

/** Task names a suite may ever create (the live install's names have no hash suffix). */
export const OWN_TASK_NAME = /^Pocket Agent (Guardian |rehearsal recovery )?[0-9a-f]{8}$/i;

type Out = { code: number; out: string };
const exec = (cmd: string, args: string[], timeoutMs = 60_000) =>
  new Promise<Out>((resolve) =>
    execFile(cmd, args, { env: process.env, windowsHide: true, timeout: timeoutMs, maxBuffer: 16 << 20 }, (e, so, se) =>
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${so}${se}` }),
    ),
  );
const same = (a: string, b: string) => a.toLowerCase().includes(b.toLowerCase());

/** Hashed Pocket Agent tasks whose XML names `root` (never the live install's tasks). */
export async function tasksOfRoot(root: string): Promise<string[]> {
  const list = await exec('schtasks.exe', ['/Query', '/FO', 'CSV', '/NH']);
  const names = new Set<string>();
  for (const line of list.out.split(/\r?\n/)) {
    const name = /^"\\?([^"]*)"/.exec(line)?.[1];
    if (name && OWN_TASK_NAME.test(name)) names.add(name);
  }
  const mine: string[] = [];
  for (const name of names) {
    const xml = await exec('schtasks.exe', ['/Query', '/TN', name, '/XML']);
    if (xml.code === 0 && same(xml.out, root)) mine.push(name);
  }
  return mine;
}

/** PIDs (with names) of processes whose command line names `root`, except this process, its parent and the query itself. */
export async function processesOfRoot(root: string): Promise<Array<{ pid: number; name: string }>> {
  const r = await exec('powershell.exe', [
    '-NoProfile',
    '-Command',
    `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${root.replace(/'/g, "''")}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.ProcessId -ne $PID -and $_.ProcessId -ne ${process.pid} -and $_.ProcessId -ne ${process.ppid} } | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`,
  ]);
  return r.out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [pid, ...name] = l.split(/\s+/);
      return { pid: Number(pid), name: name.join(' ') };
    })
    .filter((p) => Number.isFinite(p.pid) && p.pid > 0);
}

export interface CleanupReport {
  /** Own task names that were installed and are now removed. */
  tasks: string[];
  /** Tasks found by the safety net (XML naming the root) and removed. */
  netTasks: string[];
  /** Processes ended. */
  processes: Array<{ pid: number; name: string }>;
}

/**
 * Removes this run's tasks and ends its processes, nothing else. `tasks`: the names the suite
 * computed from its own home (taskName / guardianTaskName / its own safety-net task).
 */
export async function cleanupIsolation(root: string, tasks: string[]): Promise<CleanupReport> {
  if (!root || root.length < 8) throw new Error(`refusing to clean up with root "${root}"`);
  const report: CleanupReport = { tasks: [], netTasks: [], processes: [] };
  for (const name of tasks) {
    if (!OWN_TASK_NAME.test(name)) throw new Error(`refusing to remove task "${name}": not a per-run name`);
    if (await new ScheduledTask(name).remove().catch(() => false)) report.tasks.push(name);
  }
  for (const name of await tasksOfRoot(root).catch(() => [] as string[])) {
    if (tasks.includes(name)) continue;
    await exec('schtasks.exe', ['/Delete', '/TN', name, '/F']);
    report.netTasks.push(name);
  }
  // Tasks first, so nothing starts a process again while they are ended; two passes for stragglers.
  for (let pass = 0; pass < 2; pass++) {
    const procs = await processesOfRoot(root).catch(() => []);
    if (!procs.length) break;
    for (const p of procs) {
      await exec('taskkill.exe', ['/PID', String(p.pid), '/T', '/F']);
      report.processes.push(p);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return report;
}

export const describeCleanup = (r: CleanupReport): string =>
  `tasks removed: ${r.tasks.length ? r.tasks.join(', ') : 'none'}` +
  (r.netTasks.length ? `; by safety net: ${r.netTasks.join(', ')}` : '') +
  `; processes ended: ${r.processes.length ? r.processes.map((p) => `${p.name}(${p.pid})`).join(', ') : 'none'}`;
