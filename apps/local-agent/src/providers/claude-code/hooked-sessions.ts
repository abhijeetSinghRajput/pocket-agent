import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { HOOK_MARKER } from './install.js';

/**
 * Which editor sessions sent us their hooks, kept across restarts of the agent.
 *
 * The agent's list of sessions lives in memory. After a restart (an update, a crash, a Guardian
 * recovery) discovery finds the editor sessions again, but only a hook event used to prove that a
 * session had our hooks, and an idle session sends none. On 1 Jan 2027 the update to
 * 3.18.4-beta.go.2 left two idle VS Code sessions (started 29 Dec, hooks loaded) marked "started
 * before Pocket Agent hooks were installed": the phone would not let a message through, so nothing
 * could ever reconnect them. Claude Code loads hooks when a session starts, so a hook seen after the
 * session's process started proves that process runs our hooks, for as long as it lives.
 */

export interface HookedEntry {
  sessionId: string;
  cwd: string;
  /** When a hook of this session last reached us (ms). */
  at: number;
  /** The session's process, when discovery knew it. */
  pid?: number;
}

const MAX_ENTRIES = 200;
const MAX_AGE_MS = 14 * 24 * 60 * 60_000;

export class HookedSessions {
  private readonly file: string;
  private readonly entries = new Map<string, HookedEntry>();

  constructor(
    home: string,
    private readonly now: () => number = Date.now,
  ) {
    this.file = path.join(home, 'hooked-sessions.json');
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      if (Array.isArray(raw)) {
        for (const e of raw as HookedEntry[]) {
          if (e && typeof e.sessionId === 'string' && typeof e.cwd === 'string' && typeof e.at === 'number') {
            this.entries.set(e.sessionId, e);
          }
        }
      }
    } catch {
      // none yet, or unreadable: start empty (only the "restored after a restart" help is lost)
    }
    this.prune();
  }

  /** A hook of this session reached us now. */
  seen(sessionId: string, cwd: string, pid?: number): void {
    this.entries.delete(sessionId); // re-inserted last: the map keeps the newest at the end
    this.entries.set(sessionId, { sessionId, cwd, at: this.now(), ...(pid ? { pid } : {}) });
    this.prune();
    this.save();
  }

  forget(sessionId: string): void {
    if (this.entries.delete(sessionId)) this.save();
  }

  get(sessionId: string): HookedEntry | undefined {
    return this.entries.get(sessionId);
  }

  /**
   * Whether the session's CURRENT process sent us a hook: seen after that process started (its
   * start time from Claude Code's session file), or, without a start time, by that same pid.
   */
  hookedDuring(sessionId: string, process: { pid: number; startedAt?: number }): boolean {
    const e = this.entries.get(sessionId);
    if (!e) return false;
    if (process.startedAt !== undefined) return e.at >= process.startedAt;
    return e.pid !== undefined && e.pid === process.pid;
  }

  private prune(): void {
    const cutoff = this.now() - MAX_AGE_MS;
    for (const [id, e] of this.entries) if (e.at < cutoff) this.entries.delete(id);
    while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
  }

  private save(): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify([...this.entries.values()]), 'utf8');
      renameSync(tmp, this.file);
    } catch {
      // best effort: losing this only loses the help after the next restart
    }
  }
}

/** Forward slashes, no quotes, Windows case-folded: how two spellings of a home compare. */
function comparableHome(p: string): string {
  const s = p.trim().replace(/^"|"$/g, '').replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}

/** The home a Pocket Agent hook command sends to (`… --pocket-agent-hook --home "<home>"`). */
export function hookCommandHome(command: string): string | null {
  if (!command.includes(HOOK_MARKER)) return null;
  const m = /--home\s+("([^"]+)"|(\S+))/.exec(command);
  const home = m?.[2] ?? m?.[3];
  return home ? comparableHome(home) : null;
}

/** Where Claude Code keeps a session's transcript: `<config>/projects/<cwd, non-alphanumerics as ->/<id>.jsonl`. */
export async function findTranscript(claudeDir: string, sessionId: string, cwd: string): Promise<string | null> {
  if (!/^[\w-]{1,200}$/.test(sessionId)) return null;
  const root = path.join(claudeDir, 'projects');
  const direct = path.join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`);
  if (existsSync(direct)) return direct;
  // The folder's spelling differs on some systems (drive letter case, long paths): look around.
  const dirs = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const f = path.join(root, d.name, `${sessionId}.jsonl`);
    if (existsSync(f)) return f;
  }
  return null;
}

const TAIL_BYTES = 512 * 1024;

/**
 * Whether the session's own transcript shows one of OUR hooks (this home) running since `since`
 * (the current process's start): for sessions hooked before hooked-sessions.json existed. Claude
 * Code records the Stop hooks it ran ("stop_hook_summary", with each hook's command). Only the
 * file's tail is read. A hook of another home (a test install) or from before `since` proves
 * nothing about this process, and settings.json proves nothing either (read at session start).
 */
export async function transcriptShowsOurHooks(file: string, home: string, since: number): Promise<boolean> {
  const want = comparableHome(home);
  let text: string;
  try {
    const size = (await stat(file)).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const fh = await open(file, 'r');
    try {
      const buf = Buffer.alloc(size - start);
      await fh.read(buf, 0, buf.length, start);
      text = buf.toString('utf8');
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
  for (const line of text.split('\n').reverse()) {
    if (!line.includes(HOOK_MARKER)) continue;
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // the line cut by the tail, or one being written
    }
    const t = typeof j['timestamp'] === 'string' ? Date.parse(j['timestamp']) : NaN;
    if (!(t >= since)) continue;
    const commands: string[] = [];
    if (Array.isArray(j['hookInfos'])) {
      for (const h of j['hookInfos'] as Array<{ command?: unknown }>) {
        if (typeof h?.command === 'string') commands.push(h.command);
      }
    }
    const att = j['attachment'] as { type?: unknown; command?: unknown } | undefined;
    if (att && typeof att.type === 'string' && att.type.startsWith('hook') && typeof att.command === 'string') {
      commands.push(att.command);
    }
    if (commands.some((c) => hookCommandHome(c) === want)) return true;
  }
  return false;
}

/**
 * Whether a session found again after a restart runs our hooks in its current process: recorded
 * in hooked-sessions.json, or (hooked before that file existed) shown by its own transcript.
 * Returns its transcript (null if not found), or false when nothing proves it.
 */
export async function hooksProven(
  d: { sessionId: string; cwd: string; pid: number; startedAt?: number },
  ctx: { hooked: HookedSessions; claudeDir: string; home: string },
): Promise<{ transcript: string | null } | false> {
  const transcript = await findTranscript(ctx.claudeDir, d.sessionId, d.cwd);
  if (ctx.hooked.hookedDuring(d.sessionId, d)) return { transcript };
  if (d.startedAt !== undefined && transcript && (await transcriptShowsOurHooks(transcript, ctx.home, d.startedAt))) {
    return { transcript };
  }
  return false;
}
