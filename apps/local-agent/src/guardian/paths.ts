import { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * Where the Guardian lives: its own folder in the state directory, never inside the npm install,
 * so a broken, updating or removed runtime package can't take it down with it.
 *
 *   <home>\guardian\guardian.json          what to watch (paths, versions), written on install
 *   <home>\guardian\slot-a\guardian.js     its code (two slots, for verified self-updates later)
 *   <home>\guardian\slot-a\supervisor.js   a known-good supervisor, to restore a corrupt one
 *   <home>\guardian\state\                 its memory (last known good, recoveries) and health
 */
export const guardianDir = (home: string) => path.join(home, 'guardian');
export const guardianConfigFile = (home: string) => path.join(guardianDir(home), 'guardian.json');
export const guardianSlotDir = (home: string, slot: GuardianSlot) =>
  path.join(guardianDir(home), `slot-${slot}`);
export const guardianStateDir = (home: string) => path.join(guardianDir(home), 'state');
export const guardianLogFile = (home: string) => path.join(guardianDir(home), 'guardian.log');
export const guardianHealthFile = (home: string) => path.join(guardianStateDir(home), 'health.json');
export const guardianMemoryFile = (home: string) => path.join(guardianStateDir(home), 'memory.json');
export const guardianRecoveryFile = (home: string) => path.join(guardianStateDir(home), 'recovery.json');
export const guardianEventsFile = (home: string) => path.join(guardianStateDir(home), 'events.jsonl');

export type GuardianSlot = 'a' | 'b';

/** The Guardian's Task Scheduler task: one per state directory, like the supervisor's. */
export function guardianTaskName(home: string, defaultHome: string): string {
  const norm = (p: string) => path.resolve(p).toLowerCase();
  if (norm(home) === norm(defaultHome)) return 'Pocket Agent Guardian';
  return `Pocket Agent Guardian ${createHash('sha256').update(norm(home)).digest('hex').slice(0, 8)}`;
}

/** The runtime's npm install folder, its backups, and its command shims, from the npm prefix. */
export function packagePaths(prefix: string) {
  const pkgDir = path.join(prefix, 'node_modules', '@mrcodium', 'pocket-agent');
  return {
    pkgDir,
    cliPath: path.join(pkgDir, 'dist', 'cli.js'),
    previous: `${pkgDir}.previous`,
    shims: ['pocket-agent', 'pocket-agent.cmd', 'pocket-agent.ps1'].map((n) => path.join(prefix, n)),
  };
}
