import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** What the supervisor starts (written when supervision is set up; re-read on every start). */
export interface SupervisorConfig {
  version: string;
  nodePath: string;
  cliPath: string;
  /** Variables the agent gets on top of the supervisor's own (WSL: the shell's PATH etc.). */
  env?: Record<string, string>;
}

export const supervisorConfigFile = (home: string) => path.join(home, 'supervisor.json');
export const supervisorLogFile = (home: string) => path.join(home, 'supervisor.log');
/** The supervisor's own copy of its code: outside the npm install, so an update never removes it. */
export const supervisorScript = (home: string) => path.join(home, 'supervisor', 'supervisor.js');

export function readSupervisorConfig(home: string): SupervisorConfig | null {
  try {
    const c = JSON.parse(readFileSync(supervisorConfigFile(home), 'utf8')) as SupervisorConfig;
    return typeof c.cliPath === 'string' && typeof c.nodePath === 'string' ? c : null;
  } catch {
    return null;
  }
}

export function writeSupervisorConfig(home: string, c: SupervisorConfig): boolean {
  const file = supervisorConfigFile(home);
  const text = JSON.stringify(c, null, 2);
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return false;
  mkdirSync(home, { recursive: true });
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
  return true;
}

/**
 * Where the supervisor's code comes from: the published package ships a self-contained
 * `dist/supervisor.js`, copied into the state directory (stable across updates). A development
 * build (tsc output) has `supervisor-main.js` with its sibling modules and runs in place.
 */
export function placeSupervisorScript(home: string, cliPath: string): { script: string; changed: boolean } {
  const dist = path.dirname(cliPath);
  const bundle = path.join(dist, 'supervisor.js');
  if (!existsSync(bundle)) return { script: path.join(dist, 'supervisor-main.js'), changed: false };
  const target = supervisorScript(home);
  const next = readFileSync(bundle);
  if (existsSync(target) && readFileSync(target).equals(next)) return { script: target, changed: false };
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(bundle, `${target}.tmp`);
  renameSync(`${target}.tmp`, target);
  return { script: target, changed: true };
}
