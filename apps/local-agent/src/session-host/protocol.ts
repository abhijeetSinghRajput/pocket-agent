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

export interface HostInfo {
  name: string;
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
export const hostLogFile = (home: string, name: string) => path.join(hostsDir(home), `${name}.log`);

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
  command: string;
  args: string[];
  shell: boolean;
  /** Variables the agent must not get (as with spawnLines). */
  dropEnv?: string[];
}
