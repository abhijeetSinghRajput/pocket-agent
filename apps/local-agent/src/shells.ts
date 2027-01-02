import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { open, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { sameShellOwner, type ShellOwner } from '@pocket-agent/protocol';
import { shellOwnerEnv } from './shell-owner-env.js';
import { shellLaunch, type ShellKind } from './shell-kind.js';

/**
 * Live shells: long-running commands whose output the phone can watch as it is written, and stop.
 *
 * Two kinds:
 * - `wrapper`: started through `pocket-agent shell -- <command>` (any agent is told to use it for
 *   long commands). This agent runs it, so it has every byte, the exit code, and can stop it.
 * - `claude`: a Claude Code background command (`run_in_background`). Claude writes its output to a
 *   file; that file is followed. Its process is looked up by its command line (Stop, and knowing it
 *   ended); when it can't be found, the shell can't be stopped from here.
 *
 * Output is kept here (the last MAX_KEEP bytes of each shell) and asked for by the phone; live
 * chunks are sent only while a phone watches that shell (`watch`), so an unwatched chatty command
 * costs nothing. Status changes are always sent.
 */

export type ShellStatus = 'running' | 'exited' | 'stopped' | 'lost';

export interface ShellInfo {
  shellId: string;
  /** The chat it belongs to (externalSessionId), when known. */
  sessionId: string | null;
  readonly owner: ShellOwner | null;
  source: 'wrapper' | 'claude';
  command: string;
  cwd: string;
  status: ShellStatus;
  exitCode: number | null;
  startedAt: string;
  endedAt: string | null;
  canStop: boolean;
  /** Total bytes written so far (offsets into the output count from the first byte). */
  size: number;
}

export interface ShellsDeps {
  /** Sends `shell.updated` / `shell.output` to the backend. */
  send: (eventType: 'shell.updated' | 'shell.output', payload: Record<string, unknown>) => void;
  log?: (level: 'info' | 'warn', msg: string) => void;
  platform?: NodeJS.Platform;
  /** Looks up processes (tests replace it). */
  processes?: () => Promise<ProcessRow[]>;
  now?: () => number;
  /**
   * Is this Claude chat still open on this PC? While it is, a background command that Claude
   * tracks by its tool-use id is kept running however quiet it is (its end comes as a task
   * notification). Without it, the quiet rule (QUIET_END_MS) applies to every Claude shell.
   */
  sessionLive?: (sessionId: string) => boolean;
}

export interface ProcessRow {
  pid: number;
  ppid: number;
  commandLine: string;
}

/** Kept per shell (older output is dropped from the start). */
export const MAX_KEEP = 1024 * 1024;
/** At most this much text in one answer / one live chunk (well inside a 256 KB frame, escaped). */
export const MAX_CHUNK = 32 * 1024;
/** Finished shells are forgotten after this long, and at most MAX_SHELLS are kept. */
const KEEP_FINISHED_MS = 24 * 60 * 60 * 1000;
const MAX_SHELLS = 50;
/** A watch lasts this long unless renewed (the phone renews it while the shell is on screen). */
export const WATCH_MS = 60_000;
const FLUSH_MS = 400;
const FOLLOW_MS = 600;
const FIND_MS = 3_000;
/**
 * A Claude shell without a tool-use id whose process was never found ends when its file has been
 * quiet this long. (One with a tool-use id ends on Claude's task notification, or with its chat.)
 */
export const QUIET_END_MS = 15 * 60 * 1000;
/** How long the process is looked for on every find tick; after that, only every LATE_FIND_MS. */
export const FIND_WINDOW_MS = 60_000;
export const LATE_FIND_MS = 30_000;
/** Task notifications remembered for shells not followed yet (the file is found a little later). */
const MAX_ENDED_TASKS = 200;

interface Shell {
  info: ShellInfo;
  /** Output kept (its first byte is at offset `base`). */
  kept: string;
  base: number;
  pending: string;
  pendingAt: number;
  flushTimer: NodeJS.Timeout | null;
  watchUntil: number;
  /** Stop was asked: its end is reported as stopped. */
  stopping?: boolean;
  child?: ChildProcess;
  pid?: number;
  // Claude shells
  file?: string;
  filePos?: number;
  decoder?: StringDecoder;
  lastGrowth?: number;
  findUntil?: number;
  /** The Bash tool call that started it: Claude's task notification for it says it ended. */
  toolUseId?: string;
  /** Not before this time is its process looked for again (after the find window). */
  nextFind?: number;
  /** Its output file no longer exists. */
  fileGone?: boolean;
}

/** How a Claude background task ended, from its `<task-notification>`. */
export interface TaskEnd {
  status: ShellStatus;
  exitCode: number | null;
}

/**
 * A task notification's status (and summary, for the exit code) as a shell's end; undefined while
 * it still runs. completed / failed → exited, killed / stopped / cancelled → stopped.
 */
export function taskEnd(status: string, summary?: string | null): TaskEnd | undefined {
  const st = status.trim().toLowerCase();
  if (!st || st === 'running' || st === 'started' || st === 'pending') return undefined;
  if (st === 'killed' || st === 'stopped' || st === 'cancelled' || st === 'canceled')
    return { status: 'stopped', exitCode: null };
  const code = /exit(?:ed with)?[ _-]?code[:\s]*(-?\d{1,10})/i.exec(summary ?? '')?.[1];
  return { status: 'exited', exitCode: code === undefined ? null : Number(code) };
}

const newId = () => `sh_${randomBytes(9).toString('base64url')}`;

export class Shells {
  private readonly shells = new Map<string, Shell>();
  /** toolUseId → how it ended, for notifications seen before their shell is followed. */
  private readonly endedTasks = new Map<string, TaskEnd>();
  private followTimer: NodeJS.Timeout | null = null;
  private findTimer: NodeJS.Timeout | null = null;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;

  constructor(private readonly deps: ShellsDeps) {
    this.platform = deps.platform ?? process.platform;
    this.now = deps.now ?? Date.now;
  }

  list(owner?: ShellOwner): ShellInfo[] {
    this.prune();
    return [...this.shells.values()]
      .map((s) => s.info)
      .filter((i) => !owner || sameShellOwner(i.owner, owner))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  get(shellId: string): ShellInfo | undefined {
    return this.shells.get(shellId)?.info;
  }

  /**
   * Output from byte `from` on (at most MAX_CHUNK; the most recent part if more is there), and the
   * offset to ask from next. Output older than what is kept starts at the oldest kept byte.
   */
  read(
    shellId: string,
    from = 0,
    owner?: ShellOwner,
  ): { info: ShellInfo; offset: number; text: string; next: number } | null {
    const s = this.shells.get(shellId);
    if (!s || (owner && !sameShellOwner(s.info.owner, owner))) return null;
    const end = s.base + s.kept.length;
    let start = Math.max(from, s.base);
    if (end - start > MAX_CHUNK) start = end - MAX_CHUNK;
    if (start > end) start = end;
    return { info: s.info, offset: start, text: s.kept.slice(start - s.base), next: end };
  }

  /** The phone shows this shell: send its new output live for a while. */
  watch(shellId: string, owner?: ShellOwner): void {
    const s = this.shells.get(shellId);
    if (s && (!owner || sameShellOwner(s.info.owner, owner))) s.watchUntil = this.now() + WATCH_MS;
  }

  /** Runs `command` in a shell in `cwd` (the wrapper): `kind`'s shell, or the platform's. */
  start(command: string, cwd: string, owner: ShellOwner | null = null, kind?: ShellKind): ShellInfo {
    const win = this.platform === 'win32';
    const launch = shellLaunch(command, kind, this.platform, process.env);
    const child = spawn(launch.file, launch.args, {
      cwd,
      shell: launch.shell,
      windowsHide: true,
      // Its own process group elsewhere, so Stop ends everything it started.
      detached: !win,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...shellOwnerEnv(), POCKET_AGENT_MANAGED_SESSION: '1' },
    });
    const s = this.add({
      source: 'wrapper',
      command,
      cwd,
      owner,
      canStop: true,
    });
    s.child = child;
    if (child.pid) s.pid = child.pid;
    if (launch.note)
      this.append(
        s,
        `[pocket-agent] ${launch.note}
`,
      );
    const out = new StringDecoder('utf8');
    const err = new StringDecoder('utf8');
    child.stdout?.on('data', (b: Buffer) => this.append(s, out.write(b)));
    child.stderr?.on('data', (b: Buffer) => this.append(s, err.write(b)));
    child.on('error', (e) => {
      this.append(s, `\n${e.message}\n`);
      this.end(s, 'exited', 127);
    });
    child.on('close', (code, signal) => {
      this.append(s, out.end() + err.end());
      this.end(s, s.stopping || (signal && code === null) ? 'stopped' : 'exited', code);
    });
    return s.info;
  }

  /**
   * A Claude Code background command: follow the file it writes to, and look for its process.
   * Called with the Bash tool's result ("…running in background with ID: X. Output is being
   * written to: <file>").
   */
  followClaude(opts: {
    sessionId: string;
    command: string;
    cwd?: string;
    file: string;
    /** The Bash tool call's id: its task notification ends the shell (see `taskEnded`). */
    toolUseId?: string;
  }): ShellInfo {
    const owner: ShellOwner = { providerId: 'claude-code', sessionId: opts.sessionId };
    const existing = [...this.shells.values()].find(
      (s) => s.file === opts.file && sameShellOwner(s.info.owner, owner),
    );
    if (existing) return existing.info;
    const s = this.add({
      source: 'claude',
      command: opts.command,
      cwd: opts.cwd ?? '',
      owner,
      canStop: false,
    });
    s.file = opts.file;
    s.filePos = 0;
    s.decoder = new StringDecoder('utf8');
    s.lastGrowth = this.now();
    s.findUntil = this.now() + FIND_WINDOW_MS;
    if (opts.toolUseId) s.toolUseId = opts.toolUseId;
    const ended = opts.toolUseId ? this.endedTasks.get(opts.toolUseId) : undefined;
    if (ended) {
      // It finished before its file was found: read what it wrote, and end it.
      this.endedTasks.delete(opts.toolUseId!);
      void this.followFile(s)
        .catch(() => undefined)
        .then(() => this.end(s, ended.status, ended.exitCode));
      return s.info;
    }
    this.followTimer ??= setInterval(() => void this.followTick(), FOLLOW_MS);
    this.followTimer.unref?.();
    this.findTimer ??= setInterval(() => void this.findTick(), FIND_MS);
    this.findTimer.unref?.();
    void this.findTick();
    return s.info;
  }

  /**
   * Claude's `<task-notification>` for a tool call: when it is a followed background command, it
   * ended (`status` / `summary` as in the notification). Returns whether a shell was ended.
   */
  taskEnded(sessionId: string, toolUseId: string, status: string, summary?: string | null): boolean {
    const end = taskEnd(status, summary);
    if (!end || !toolUseId) return false;
    const owner: ShellOwner = { providerId: 'claude-code', sessionId };
    const s = [...this.shells.values()].find(
      (x) => x.toolUseId === toolUseId && sameShellOwner(x.info.owner, owner),
    );
    if (!s) {
      // Maybe not followed yet (its file is still being looked for): remembered for a while.
      this.endedTasks.set(toolUseId, end);
      while (this.endedTasks.size > MAX_ENDED_TASKS)
        this.endedTasks.delete(this.endedTasks.keys().next().value!);
      return false;
    }
    if (s.info.endedAt) return false;
    void this.followFile(s)
      .catch(() => undefined)
      .then(() => this.end(s, s.stopping && end.status === 'exited' ? 'stopped' : end.status, end.exitCode));
    return true;
  }

  /** A Claude chat ended: its background commands whose process isn't tracked are lost. */
  sessionEnded(sessionId: string): void {
    const owner: ShellOwner = { providerId: 'claude-code', sessionId };
    for (const s of this.shells.values())
      if (s.file && !s.pid && s.info.status === 'running' && sameShellOwner(s.info.owner, owner))
        this.end(s, 'lost', null);
  }

  /** Stops a running shell (and everything it started). */
  async stop(shellId: string, owner?: ShellOwner): Promise<boolean> {
    const s = this.shells.get(shellId);
    if (
      !s ||
      (owner && !sameShellOwner(s.info.owner, owner)) ||
      s.info.status !== 'running' ||
      !s.pid ||
      s.stopping
    )
      return false;
    s.stopping = true;
    await killTree(s.pid, this.platform, s.info.source === 'wrapper');
    // A Claude shell has no close event of ours: it ends here. A wrapper's ends on its close event.
    if (s.info.source === 'claude') {
      await this.followFile(s).catch(() => undefined);
      this.end(s, 'stopped', null);
    }
    return true;
  }

  /** After a reconnect: what runs now (the backend relays it to the app). */
  resend(): void {
    for (const s of this.shells.values()) this.deps.send('shell.updated', { ...s.info });
  }

  dispose(): void {
    if (this.followTimer) clearInterval(this.followTimer);
    if (this.findTimer) clearInterval(this.findTimer);
    for (const s of this.shells.values()) if (s.flushTimer) clearTimeout(s.flushTimer);
  }

  // ── internals ────────────────────────────────────────────────────────────

  private add(p: Pick<ShellInfo, 'source' | 'command' | 'cwd' | 'owner' | 'canStop'>): Shell {
    this.prune();
    const info: ShellInfo = {
      shellId: newId(),
      ...p,
      owner: p.owner && Object.freeze({ ...p.owner }),
      sessionId: p.owner?.sessionId ?? null,
      command: p.command.slice(0, 2000),
      cwd: p.cwd.slice(0, 1024),
      status: 'running',
      exitCode: null,
      startedAt: new Date(this.now()).toISOString(),
      endedAt: null,
      size: 0,
    };
    const s: Shell = { info, kept: '', base: 0, pending: '', pendingAt: 0, flushTimer: null, watchUntil: 0 };
    this.shells.set(info.shellId, s);
    this.deps.send('shell.updated', { ...info });
    return s;
  }

  private append(s: Shell, text: string): void {
    if (!text) return;
    s.kept += text;
    s.info.size += text.length;
    if (s.kept.length > MAX_KEEP) {
      const drop = s.kept.length - MAX_KEEP;
      s.kept = s.kept.slice(drop);
      s.base += drop;
    }
    if (s.watchUntil <= this.now()) return;
    if (!s.pending) s.pendingAt = s.info.size - text.length;
    s.pending += text;
    s.flushTimer ??= setTimeout(() => this.flush(s), FLUSH_MS);
  }

  private flush(s: Shell): void {
    if (s.flushTimer) clearTimeout(s.flushTimer);
    s.flushTimer = null;
    if (!s.pending) return;
    let offset = s.pendingAt;
    let text = s.pending;
    // Too much at once: the newest part (the phone asks for the gap if it wants it).
    if (text.length > MAX_CHUNK) {
      offset += text.length - MAX_CHUNK;
      text = text.slice(-MAX_CHUNK);
    }
    s.pending = '';
    this.deps.send('shell.output', {
      shellId: s.info.shellId,
      sessionId: s.info.sessionId,
      owner: s.info.owner,
      offset,
      text,
    });
  }

  private end(s: Shell, status: ShellStatus, exitCode: number | null): void {
    if (s.info.endedAt) return;
    this.flush(s);
    s.info.status = status;
    s.info.exitCode = exitCode;
    s.info.endedAt = new Date(this.now()).toISOString();
    s.info.canStop = false;
    s.child = undefined;
    this.deps.send('shell.updated', { ...s.info });
  }

  private prune(): void {
    const cutoff = this.now() - KEEP_FINISHED_MS;
    for (const [id, s] of this.shells)
      if (s.info.endedAt && Date.parse(s.info.endedAt) < cutoff) this.shells.delete(id);
    if (this.shells.size < MAX_SHELLS) return;
    // Too many: the oldest finished ones go first.
    const finished = [...this.shells.values()]
      .filter((s) => s.info.status !== 'running')
      .sort((a, b) => a.info.startedAt.localeCompare(b.info.startedAt));
    while (this.shells.size >= MAX_SHELLS && finished.length)
      this.shells.delete(finished.shift()!.info.shellId);
  }

  private async followTick(): Promise<void> {
    const claude = [...this.shells.values()].filter((s) => s.file && s.info.status === 'running');
    if (!claude.length && this.followTimer) {
      clearInterval(this.followTimer);
      this.followTimer = null;
      return;
    }
    for (const s of claude) {
      await this.followFile(s).catch((e: NodeJS.ErrnoException) => {
        if (e?.code === 'ENOENT') s.fileGone = true;
      });
      if (s.pid || s.info.endedAt) continue;
      if (s.toolUseId && this.deps.sessionLive) {
        // Claude tells when it ends (task notification): only its chat ending, or its file
        // going away, makes it lost. However quiet it is while the chat is open, it runs.
        if (!this.deps.sessionLive(s.info.sessionId ?? '') || s.fileGone) this.end(s, 'lost', null);
        continue;
      }
      // Never found its process: it ends when the file has been quiet for long.
      if (s.findUntil! < this.now() && this.now() - s.lastGrowth! > QUIET_END_MS) this.end(s, 'lost', null);
    }
  }

  private async followFile(s: Shell): Promise<void> {
    const st = await stat(s.file!);
    s.fileGone = false;
    if (st.size < s.filePos!) s.filePos = 0; // replaced
    if (st.size === s.filePos) return;
    const fh = await open(s.file!, 'r');
    try {
      const len = Math.min(st.size - s.filePos!, 4 * MAX_CHUNK);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, s.filePos!);
      s.filePos! += bytesRead;
      s.lastGrowth = this.now();
      this.append(s, s.decoder!.write(buf.subarray(0, bytesRead)));
    } finally {
      await fh.close();
    }
  }

  private async findTick(): Promise<void> {
    const claude = [...this.shells.values()].filter((s) => s.file && s.info.status === 'running');
    if (!claude.length && this.findTimer) {
      clearInterval(this.findTimer);
      this.findTimer = null;
      return;
    }
    const now = this.now();
    // In its first minute, looked for on every tick; one Claude tracks by tool-use id is still
    // looked for after that (less often), so a process found late is adopted.
    const looking = claude.filter(
      (s) => !s.pid && (s.findUntil! > now || (!!s.toolUseId && (s.nextFind ?? 0) <= now)),
    );
    for (const s of looking) if (s.findUntil! <= now) s.nextFind = now + LATE_FIND_MS;
    const tracked = claude.filter((s) => s.pid);
    // Ended? (cheap: no process listing needed)
    for (const s of tracked) {
      if (!alive(s.pid!)) {
        await this.followFile(s).catch(() => undefined);
        this.end(s, 'exited', null);
      }
    }
    if (!looking.length) return;
    const rows = await (this.deps.processes ?? (() => listProcesses(this.platform)))().catch(() => []);
    for (const s of looking) {
      const pid = findCommandProcess(rows, s.info.command, this.platform);
      if (!pid) continue;
      s.pid = pid;
      s.info.canStop = true;
      this.deps.send('shell.updated', { ...s.info });
    }
  }
}

/** How a command appears inside the shell's command line (Claude runs it in `eval '…'`). */
export function commandNeedle(command: string, platform: NodeJS.Platform): string {
  let n = command.trim().replace(/'/g, `'\\''`);
  if (platform === 'win32') n = n.replace(/"/g, '\\"');
  return n.slice(0, 200);
}

/**
 * The outermost process running `command`: the one whose command line holds it and whose parent's
 * doesn't. Undefined when none (or the command is too short to tell apart).
 */
export function findCommandProcess(
  rows: ProcessRow[],
  command: string,
  platform: NodeJS.Platform,
): number | undefined {
  const needle = commandNeedle(command, platform);
  if (needle.length < 4) return undefined;
  const hits = rows.filter((r) => r.commandLine.includes(needle));
  const pids = new Set(hits.map((h) => h.pid));
  const outer = hits.filter((h) => !pids.has(h.ppid));
  return outer.length === 1 ? outer[0]!.pid : undefined;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 20_000 }, (err, out) =>
      err ? reject(err) : resolve(String(out)),
    ),
  );
}

/** The shells running on this PC (bash, sh, cmd, PowerShell), with their command lines. */
export async function listProcesses(platform: NodeJS.Platform): Promise<ProcessRow[]> {
  if (platform === 'win32') {
    const out = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='bash.exe' OR Name='sh.exe' OR Name='cmd.exe' OR Name='powershell.exe' OR Name='pwsh.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress",
    ]);
    const parsed = JSON.parse(out.trim() || '[]') as unknown;
    const list = (Array.isArray(parsed) ? parsed : [parsed]) as Array<Record<string, unknown>>;
    return list
      .filter((r) => typeof r['CommandLine'] === 'string')
      .map((r) => ({
        pid: Number(r['ProcessId']),
        ppid: Number(r['ParentProcessId']),
        commandLine: r['CommandLine'] as string,
      }));
  }
  const out = await run('ps', ['-axo', 'pid=,ppid=,args=']);
  return out
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), commandLine: m[3]! }));
}

/** Ends a process and everything it started. */
export async function killTree(pid: number, platform: NodeJS.Platform, ownGroup: boolean): Promise<void> {
  if (platform === 'win32') {
    await run('taskkill', ['/PID', String(pid), '/T', '/F']).catch(() => undefined);
    return;
  }
  try {
    if (ownGroup) process.kill(-pid, 'SIGTERM');
    else {
      await run('pkill', ['-TERM', '-P', String(pid)]).catch(() => undefined);
      process.kill(pid, 'SIGTERM');
    }
  } catch {
    /* already gone */
  }
}

/** From a Claude Code Bash result: the file a background command writes to. */
export function claudeBackgroundFile(output: string): string | undefined {
  const m = /Output is being written to:\s*(.+?\.output)\b/.exec(output);
  return m?.[1]?.trim();
}

/**
 * From a Claude Code Bash result seen through hooks (they carry only the task id): the background
 * task's id. See summarize.ts ("Running in the background (task …).").
 */
export function claudeBackgroundTask(output: string): string | undefined {
  return (
    /Running in the background \(task ([\w-]{1,64})\)/.exec(output)?.[1] ??
    /running in background with ID: ([\w-]{1,64})/.exec(output)?.[1]
  );
}

/**
 * Where Claude Code writes a background task's output: in the temp folder, under `claude` (or
 * `claude-<uid>`), then a project hash, the session id, `tasks`, and `<task>.output`. Looked for a
 * few times (the file may appear just after the tool returns).
 */
export async function findClaudeTaskFile(
  sessionId: string,
  taskId: string,
  tmp: string = os.tmpdir(),
  tries = 10,
): Promise<string | undefined> {
  if (!/^[\w-]{1,100}$/.test(sessionId) || !/^[\w-]{1,64}$/.test(taskId)) return undefined;
  for (let n = 0; n < tries; n++) {
    const roots = (await readdir(tmp).catch(() => [] as string[]))
      .filter((d) => d === 'claude' || d.startsWith('claude-'))
      .map((d) => path.join(tmp, d));
    for (const root of roots) {
      for (const hash of await readdir(root).catch(() => [] as string[])) {
        const file = path.join(root, hash, sessionId, 'tasks', `${taskId}.output`);
        if (
          await stat(file)
            .then((s) => s.isFile())
            .catch(() => false)
        )
          return file;
      }
    }
    if (n < tries - 1) await new Promise((r) => setTimeout(r, 500));
  }
  return undefined;
}
