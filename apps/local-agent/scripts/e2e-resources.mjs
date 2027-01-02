// Resource limits for the e2e runner (scripts/e2e.mjs). Added after the 27 Dec 2026 incident: real-
// timing suites run three at a time on the production PC drove it out of memory (about 150 MB free,
// 24,000 pages/s); the live agent stopped answering and was killed as hung.
//
// Pure functions (unit-tested in test/e2e-resources.test.ts); the runner feeds them os.freemem().
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Rough peak memory of one suite (agent, supervisor, Guardian, hosts, stand-ins, API + its DB clients). */
export function suiteMemoryMb(suite, { api = false, timing = 'fast' } = {}) {
  const base = api ? 1800 : 1200;
  return timing === 'real' ? Math.round(base * 1.25) : base;
}

/**
 * Suites at a time. Never more than requested, never more than fit in memory above the reserve;
 * at most 1 on a PC where a live Pocket Agent runs, unless explicitly allowed. At least 1 (the
 * runner then waits for memory before starting it, see mayStart).
 */
export function planConcurrency({ requested, freeMb, reserveMb, perSuiteMb, livePc, allowLivePc = false }) {
  const fit = Math.floor((freeMb - reserveMb) / perSuiteMb);
  let n = Math.min(requested, Math.max(1, fit));
  if (livePc && !allowLivePc) n = Math.min(n, 1);
  return Math.max(1, n);
}

/** Whether a suite needing `needMb` may start now, with `runningMb` already promised to running suites. */
export function mayStart({ freeMb, reserveMb, needMb }) {
  return freeMb - needMb >= reserveMb;
}

/** Available memory in MB. */
export const freeMb = () => Math.round(os.freemem() / 2 ** 20);

/** Whether the user's live Pocket Agent runs on this PC (its pid file names a running process). */
export function livePocketAgent(env = process.env) {
  const home =
    env.POCKET_AGENT_LIVE_HOME ??
    (process.platform === 'win32'
      ? path.join(env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'PocketAgent')
      : path.join(os.homedir(), '.pocket-agent'));
  const pidFile = path.join(home, 'agent.pid');
  if (!existsSync(pidFile)) return false;
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}
