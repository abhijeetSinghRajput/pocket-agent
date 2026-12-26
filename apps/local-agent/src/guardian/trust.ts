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

/**
 * A Task Scheduler action the Guardian (or the supervisor) may register from guardian.json:
 * exactly a windowless console host under %SystemRoot%\System32, running this PC's node, on a
 * script inside the Guardian's own slots or the supervisor's folder. Anything else is refused:
 * a tampered guardian.json must not turn a repair into running arbitrary programs.
 */
export function checkTaskAction(
  action: { command: string; args: string[] } | undefined,
  cfg: Pick<GuardianConfig, 'nodePath' | 'home'>,
  systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows',
): { ok: true } | { ok: false; reason: string } {
  if (!action || typeof action.command !== 'string' || !Array.isArray(action.args))
    return { ok: false, reason: 'no task action' };
  const norm = (p: string) =>
    path
      .resolve(p)
      .replace(/[\\/]+$/, '')
      .toLowerCase();
  const conhost = norm(path.join(systemRoot, 'System32', 'conhost.exe'));
  if (norm(action.command) !== conhost) return { ok: false, reason: `the task command is not ${conhost}` };
  const [flag, node, script] = action.args;
  if (flag !== '--headless') return { ok: false, reason: 'the task does not run a headless console host' };
  if (typeof node !== 'string' || norm(node) !== norm(cfg.nodePath))
    return { ok: false, reason: "the task does not run this PC's node" };
  if (typeof script !== 'string' || !script) return { ok: false, reason: 'the task has no script' };
  const s = norm(script);
  const home = norm(cfg.home);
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
