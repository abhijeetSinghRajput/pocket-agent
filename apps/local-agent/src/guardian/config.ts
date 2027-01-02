import { readFileSync } from 'node:fs';
import { guardianConfigFile, type GuardianSlot } from './paths.js';

/**
 * What the Guardian watches, written by `pocket-agent guardian on` (and refreshed by later
 * installs). Everything it needs to repair supervision is here, so it never has to load the
 * runtime package to do so. Versioned so a native Guardian can read the same file.
 */
export interface GuardianConfig {
  schema: 1;
  /** The Guardian code in use (`guardian.js` in this slot). */
  slot: GuardianSlot;
  version: string;
  home: string;
  nodePath: string;
  /** The npm prefix the runtime is installed into (its package, backups and shims are there). */
  prefix: string;
  /** DOMAIN\user the tasks run as. */
  userId: string;
  supervisorTask: string;
  guardianTask: string;
  /** The Guardian task's action (so the supervisor can put the task back if it goes missing). */
  guardianAction: { command: string; args: string[] };
  /** The supervisor task's action (so the Guardian can put that task back). */
  supervisorAction: { command: string; args: string[] };
  /**
   * Where health goes when the Guardian reports it (read-only in G1). A list, so an independent
   * recovery endpoint can be added later without changing the runtime.
   */
  endpoints?: string[];
  /** The npm registry a reinstall/update downloads from (tests point it at a fake; default npmjs). */
  npmRegistry?: string;
  /**
   * Which Guardian the task runs: the Node bundle (guardian.js in `slot`, the default when absent)
   * or the native (Go) binary at <home>\guardian\slot-b\guardian.exe. The Node files stay in `slot`
   * either way, so switching back never needs the package.
   */
  impl?: 'node' | 'go';
  /** The native binary in use (impl 'go'): where, its sha256, and what `--version` said. */
  native?: { path: string; sha256: string; version: string };
}

export function readGuardianConfig(home: string): GuardianConfig | null {
  try {
    const c = JSON.parse(readFileSync(guardianConfigFile(home), 'utf8')) as GuardianConfig;
    return c && c.schema === 1 && typeof c.prefix === 'string' && typeof c.nodePath === 'string' ? c : null;
  } catch {
    return null;
  }
}
