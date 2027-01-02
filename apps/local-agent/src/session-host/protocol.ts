import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * Session hosts (Phase 4a): a small process that owns an agent's line-speaking process (Codex's
 * app-server today) so that it keeps running when the Pocket Agent runtime restarts. The runtime
 * talks to it over a local pipe:
 *
 * host → runtime, one JSON object per line:
 *   {"h":"hello","fresh":bool,"pid":n,"childPid":n,"version":"…"}   after the runtime's hello
 *   {"s":<seq>,"l":"<line from the agent>"}                          every agent line, numbered
 *   {"h":"exit","reason":"…"}                                         the agent process ended
 * runtime → host:
 *   {"h":"hello","token":"…"}                                         first, always
 *   {"h":"ack","s":<seq>}                                             lines up to seq are handled
 *   {"h":"stop"}                                                      end the agent and the host
 *   anything else: a line for the agent (requests get their ids renumbered by the host, so a
 *   reply meant for an earlier runtime can never answer a request of this one)
 */

/**
 * The pipe protocol's version. A runtime drives hosts of the versions it knows (HOST_PROTOCOLS);
 * a host of another version is left alone (its conversation goes on; it ends when idle).
 */
export const HOST_PROTOCOL = 1;
export const HOST_PROTOCOLS: readonly number[] = [1];

export type HostKind = 'codex' | 'claude';

/** What a runtime needs to take a conversation over (written by the runtime that started it). */
export interface HostMeta {
  provider: 'codex' | 'claude-code';
  /** The chat (Claude: its session id; Codex: the app-server, shared by its chats). */
  chatId?: string;
  projectPath?: string;
}

export interface HostInfo {
  name: string;
  kind?: HostKind;
  protocol?: number;
  meta?: HostMeta;
  pipe: string;
  token: string;
  pid: number;
  childPid: number | null;
  version: string;
  startedAt: string;
}

export const hostsDir = (home: string) => path.join(home, 'hosts');
export const hostInfoFile = (home: string, name: string) => path.join(hostsDir(home), `${name}.json`);
/** What the agent process gets as its environment (the runtime's, written when it starts the host). */
export const hostEnvFile = (home: string, name: string) => path.join(hostsDir(home), `${name}.env.json`);
/**
 * What a new host needs and others must not see (its token, its agent's command line): written by
 * the runtime just before the host starts, read and removed by the host. Not on the host's command
 * line, which every process of the session can read. (Not `.json`: it is no host's info file.)
 */
export const hostLaunchFile = (home: string, name: string) => path.join(hostsDir(home), `${name}.launch`);
export const hostLogFile = (home: string, name: string) => path.join(hostsDir(home), `${name}.log`);
/** Unacknowledged lines beyond what the host keeps in memory. */
export const hostSpoolFile = (home: string, name: string) => path.join(hostsDir(home), `${name}.spool.jsonl`);

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

export function hostPipe(home: string, name: string, platform = process.platform): string {
  const key = hash(`${platform === 'win32' ? path.resolve(home).toLowerCase() : path.resolve(home)}:${name}`);
  if (platform === 'win32') return `\\\\.\\pipe\\pocket-agent-host-${key}`;
  const inHome = path.join(hostsDir(home), `${name}.sock`);
  return Buffer.byteLength(inHome) < 100 ? inHome : path.join(os.tmpdir(), `pocket-agent-host-${key}.sock`);
}

export function readHostInfo(home: string, name: string): HostInfo | null {
  try {
    return JSON.parse(readFileSync(hostInfoFile(home, name), 'utf8')) as HostInfo;
  } catch {
    return null;
  }
}

export function writeHostInfo(home: string, info: HostInfo): void {
  mkdirSync(hostsDir(home), { recursive: true });
  const file = hostInfoFile(home, info.name);
  writeFileSync(`${file}.tmp`, JSON.stringify(info), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

/** Every host info file of this state folder (live or not: a host that crashed leaves its file). */
export function hostInfos(home: string): HostInfo[] {
  let names: string[];
  try {
    names = readdirSync(hostsDir(home)).filter((f) => f.endsWith('.json') && !f.endsWith('.env.json'));
  } catch {
    return [];
  }
  return names.map((f) => readHostInfo(home, f.replace(/\.json$/, ''))).filter((i): i is HostInfo => !!i);
}

/** Whether a process with this pid runs (a host that did not answer may still be there). */
export const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** Something listens on the pipe (a bare connect, closed at once: no hello, so no host takes it as a runtime). */
function pipeHeld(pipe: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(pipe);
    const done = (v: boolean) => {
      clearTimeout(t);
      sock.removeAllListeners();
      sock.on('error', () => undefined);
      sock.destroy();
      resolve(v);
    };
    const t = setTimeout(() => done(false), timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/**
 * The hosts that really run: their process is alive and their pipe is held. Not the info files
 * (a crashed host, or one ended by its PC's shutdown, leaves its file behind).
 */
export async function liveHosts(home: string, timeoutMs = 1_000): Promise<HostInfo[]> {
  const all = hostInfos(home).filter((i) => Number.isInteger(i.pid) && i.pid > 0 && pidAlive(i.pid));
  const held = await Promise.all(all.map((i) => pipeHeld(i.pipe, timeoutMs)));
  return all.filter((_, k) => held[k]);
}

/**
 * Removes environment files no starting host still needs (3.18.2 and earlier left one per host,
 * with the user's whole environment, secrets included). Kept: one younger than `graceMs` (a host
 * may be starting with it). Returns how many were removed.
 */
export function removeStaleEnvFiles(home: string, graceMs = 120_000, now = Date.now()): number {
  let n = 0;
  let files: string[];
  try {
    files = readdirSync(hostsDir(home)).filter((f) => f.endsWith('.env.json'));
  } catch {
    return 0;
  }
  for (const f of files) {
    const file = path.join(hostsDir(home), f);
    try {
      if (now - statSync(file).mtimeMs < graceMs) continue;
      rmSync(file, { force: true });
      n++;
    } catch {
      /* gone already, or in use: next time */
    }
  }
  return n;
}

export function removeHostInfo(home: string, name: string, pid: number): void {
  const info = readHostInfo(home, name);
  if (info && info.pid === pid) rmSync(hostInfoFile(home, name), { force: true });
}

export interface HostSpec {
  kind: HostKind;
  command: string;
  args: string[];
  shell: boolean;
  cwd?: string;
  /** Variables the agent must not get (as with spawnLines). */
  dropEnv?: string[];
  meta?: HostMeta;
}
