import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
