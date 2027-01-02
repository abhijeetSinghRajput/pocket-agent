// What the Guardian trusts beyond its pinned keys: which API hosts are Pocket Agent's, when test
// overrides (test keys, test timing) may be honoured, and which Task Scheduler actions it will
// register from guardian.json. Node built-ins only: part of the Guardian's frozen bundle.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { GuardianConfig } from './config.js';
import { guardianConfigFile, guardianDir } from './paths.js';

/**
 * The production API hosts, pinned: fix-api-url only ever sets config.json's apiUrl to the
 * Guardian's own endpoint when its host is one of these (or a loopback test API, see below).
 */
export const PINNED_API_HOSTS: readonly string[] = Object.freeze(['pocket-agent-api.onrender.com']);

/** A loopback URL (a test API on this PC): 127.0.0.0/8, ::1 or localhost. */
export function isLoopbackUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  try {
    const h = new URL(url).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
  } catch {
    return false;
  }
}

export function isPinnedApiUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && PINNED_API_HOSTS.includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** The API this Guardian reports to: guardian.json's first endpoint, else config.json's apiUrl. */
export function guardianApiUrl(home: string): string | undefined {
  try {
    const c = JSON.parse(readFileSync(guardianConfigFile(home), 'utf8')) as { endpoints?: unknown };
    const e = Array.isArray(c.endpoints) ? c.endpoints[0] : undefined;
    if (typeof e === 'string' && e) return e;
  } catch {
    /* no guardian.json */
  }
  try {
    const c = JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8')) as { apiUrl?: unknown };
    return typeof c.apiUrl === 'string' ? c.apiUrl : undefined;
  } catch {
    return undefined;
  }
}

const warned = new Set<string>();
/**
 * Test overrides (<home>/guardian/test-*.json, POCKET_AGENT_GUARDIAN_TIMING) are honoured only by
 * a Guardian whose API is a loopback URL: a test on this PC. A production Guardian ignores them (and
 * says so once per file), so a file dropped into the state folder can never add a trusted key.
 */
export function testOverridesAllowed(home: string, log?: (msg: string) => void, what?: string): boolean {
  if (isLoopbackUrl(guardianApiUrl(home))) return true;
  if (log && what && !warned.has(what)) {
    const file = path.join(guardianDir(home), what);
    if (what.startsWith('POCKET_AGENT_') ? process.env[what] !== undefined : existsSync(file)) {
      warned.add(what);
      log(`${what} ignored: test overrides are honoured only when the API is a loopback URL`);
    }
  }
  return false;
}

/** Tests only: forgets which overrides were already reported. */
export function resetTestOverrideWarnings(): void {
  warned.clear();
}

/** guardian/state/runtime.json: the Node runtime the native Guardian provisioned (provision-runtime). */
export const guardianRuntimeFile = (home: string) => path.join(guardianDir(home), 'state', 'runtime.json');

/**
 * The node binary of the runtime the native Guardian verified and made current (runtime.json's
 * `current`), as an absolute path; null when there is none or the record is malformed. The path is
 * computed from {node, platform, arch} (runtimeLayout in repairs.ts), never read from the file.
 */
export function currentRuntimeNodePath(home: string): string | null {
  try {
    const r = JSON.parse(readFileSync(guardianRuntimeFile(home), 'utf8')) as { current?: unknown };
    const c = r?.current as { node?: unknown; platform?: unknown; arch?: unknown } | null | undefined;
    if (!c || typeof c !== 'object') return null;
    const { node, platform, arch } = c;
    if (typeof node !== 'string' || !/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(node)) return null;
    if (platform !== 'win32' && platform !== 'linux' && platform !== 'darwin') return null;
    if (arch !== 'x64' && arch !== 'arm64') return null;
    const dir = path.join(home, 'runtime', `node-${node}-${platform}-${arch}`);
    return platform === 'win32' ? path.join(dir, 'node.exe') : path.join(dir, 'bin', 'node');
  } catch {
    return null;
  }
}

/** What checkTaskAction trusts: guardian.json's nodePath and home, and the verified runtime. */
export interface TaskTrust {
  nodePath: string;
  home: string;
  /** currentRuntimeNodePath(home): the only node under <home>\runtime a task may run. */
  runtimeNodePath?: string | null;
}

/** checkTaskAction's trust for a config: its nodePath and home, and the home's verified runtime. */
export const taskTrust = (cfg: Pick<GuardianConfig, 'nodePath' | 'home'>): TaskTrust => ({
  nodePath: cfg.nodePath,
  home: cfg.home,
  runtimeNodePath: currentRuntimeNodePath(cfg.home),
});

/** The native Guardian's binaries: <home>\guardian\slot-a|slot-b\guardian.exe. */
const NATIVE_SLOTS = ['slot-a', 'slot-b'] as const;

/**
 * A Task Scheduler action the Guardian (or the supervisor) may register from guardian.json.
 * Exactly one of two shapes; anything else is refused (a tampered guardian.json must not turn a
 * repair into running arbitrary programs):
 *
 * - a windowless console host under %SystemRoot%\System32, running this PC's node, on a script
 *   inside the Guardian's own slots or the supervisor's folder. A node under <home>\runtime is
 *   accepted only if it is the verified current runtime (`runtimeNodePath`);
 * - the native Guardian: <home>\guardian\slot-a|slot-b\guardian.exe, with exactly
 *   `--home <home>` (no console host, no node).
 */
export function checkTaskAction(
  action: { command: string; args: string[] } | undefined,
  cfg: TaskTrust,
  systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows',
): { ok: true } | { ok: false; reason: string } {
  if (!action || typeof action.command !== 'string' || !Array.isArray(action.args))
    return { ok: false, reason: 'no task action' };
  const norm = (p: string) =>
    path
      .resolve(p)
      .replace(/[\\/]+$/, '')
      .toLowerCase();
  const home = norm(cfg.home);
  const command = norm(action.command);
  if (NATIVE_SLOTS.some((slot) => command === norm(path.join(guardianDir(cfg.home), slot, 'guardian.exe')))) {
    const [flag, h, ...rest] = action.args;
    if (flag !== '--home' || typeof h !== 'string' || norm(h) !== home || rest.length > 0)
      return { ok: false, reason: "the native Guardian's task must be exactly --home <home>" };
    return { ok: true };
  }
  const conhost = norm(path.join(systemRoot, 'System32', 'conhost.exe'));
  if (command !== conhost) return { ok: false, reason: `the task command is not ${conhost}` };
  const [flag, node, script] = action.args;
  if (flag !== '--headless') return { ok: false, reason: 'the task does not run a headless console host' };
  if (typeof node !== 'string' || norm(node) !== norm(cfg.nodePath))
    return { ok: false, reason: "the task does not run this PC's node" };
  const runtimeDir = norm(path.join(cfg.home, 'runtime'));
  if (
    norm(node).startsWith(`${runtimeDir}${path.sep}`) &&
    (!cfg.runtimeNodePath || norm(node) !== norm(cfg.runtimeNodePath))
  )
    return { ok: false, reason: "the task's node is not a verified runtime" };
  if (typeof script !== 'string' || !script) return { ok: false, reason: 'the task has no script' };
  const s = norm(script);
  const inside = (dir: string) => s.startsWith(`${dir}${path.sep}`) && !s.slice(dir.length).includes('..');
  const slots =
    s.startsWith(`${norm(guardianDir(cfg.home))}${path.sep}slot-`) && inside(norm(guardianDir(cfg.home)));
  const supervisor = inside(norm(path.join(home, 'supervisor')));
  if (!slots && !supervisor)
    return { ok: false, reason: "the task's script is outside the Guardian's and the supervisor's folders" };
  for (const a of action.args.slice(3))
    if (typeof a !== 'string' || /[\r\n]/.test(a)) return { ok: false, reason: 'bad task arguments' };
  return { ok: true };
}

/** The program a task action runs from the Guardian's files: guardian.exe itself, or the script. */
export const taskProgram = (action: { command: string; args: string[] }): string | undefined =>
  /[\\/]guardian\.exe$/i.test(action.command) ? action.command : action.args[2];
