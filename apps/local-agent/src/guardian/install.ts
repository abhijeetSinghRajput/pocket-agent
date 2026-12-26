import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { queryLock, type LockState } from '../instance-lock.js';
import { readIntent, setIntent } from '../intent.js';
import { killTree } from '../proc.js';
import { ScheduledTask, taskName, windowsSupervisorAction, type Run } from '../scheduled-task.js';
import { supervisorScript } from '../supervisor-config.js';
import { readGuardianConfig, type GuardianConfig } from './config.js';
import { guardianRegisteredFile } from './identity.js';
import { guardianConfigFile, guardianDir, guardianSlotDir, guardianTaskName } from './paths.js';
import { checkTaskAction } from './trust.js';

export interface GuardianInstallContext {
  home: string;
  defaultHome: string;
  /** The runtime's cli.js (its dist/ holds guardian.js and supervisor.js to copy out). */
  cliPath: string;
  nodePath: string;
  userId: string;
  version: string;
  /** Where the Guardian reports health (the API this PC is paired with). */
  apiUrl?: string;
  run?: Run;
  systemRoot?: string;
}

/** The npm prefix a cli.js belongs to (<prefix>/node_modules/@mrcodium/pocket-agent/dist/cli.js). */
export function prefixOf(cliPath: string): string {
  return path.resolve(path.dirname(cliPath), '..', '..', '..', '..');
}

function copyAtomic(from: string, to: string): void {
  mkdirSync(path.dirname(to), { recursive: true });
  copyFileSync(from, `${to}.tmp`);
  renameSync(`${to}.tmp`, to);
}

/** The Guardian task's action: a windowless console host → node → the Guardian's own copy. */
export function guardianAction(
  nodePath: string,
  script: string,
  home: string,
  systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows',
) {
  const conhost = `${systemRoot.replace(/[\\/]+$/, '')}\\System32\\conhost.exe`;
  return { command: conhost, args: ['--headless', nodePath, script, '--home', home] };
}

/**
 * Turns the Guardian on: copies its code (and a known-good supervisor) out of the package into its
 * own slot, writes what it watches, registers its task and starts it. Never needs administrator
 * rights. Records the choice (intent), and the current supervision choice if none was recorded.
 */
export async function installGuardian(ctx: GuardianInstallContext): Promise<GuardianConfig> {
  const dist = path.dirname(ctx.cliPath);
  const bundle = path.join(dist, 'guardian.js');
  if (!existsSync(bundle))
    throw new Error('This version of Pocket Agent has no Guardian (guardian.js missing).');
  const slot = 'a' as const;
  const dir = guardianSlotDir(ctx.home, slot);
  const target = path.join(dir, 'guardian.js');
  const changed = !existsSync(target) || !readFileSync(target).equals(readFileSync(bundle));
  copyAtomic(bundle, target);
  if (existsSync(path.join(dist, 'supervisor.js')))
    copyAtomic(path.join(dist, 'supervisor.js'), path.join(dir, 'supervisor.js'));
  const supTask = taskName(ctx.home, ctx.defaultHome);
  const gTask = guardianTaskName(ctx.home, ctx.defaultHome);
  const gAction = guardianAction(ctx.nodePath, path.join(dir, 'guardian.js'), ctx.home, ctx.systemRoot);
  const cfg: GuardianConfig = {
    schema: 1,
    slot,
    version: ctx.version,
    home: ctx.home,
    nodePath: ctx.nodePath,
    prefix: prefixOf(ctx.cliPath),
    userId: ctx.userId,
    supervisorTask: supTask,
    guardianTask: gTask,
    guardianAction: gAction,
    ...(ctx.apiUrl ? { endpoints: [ctx.apiUrl] } : {}),
    supervisorAction: windowsSupervisorAction(
      ctx.nodePath,
      supervisorScript(ctx.home),
      ctx.home,
      ctx.defaultHome,
      ctx.systemRoot,
    ),
  };
  mkdirSync(guardianDir(ctx.home), { recursive: true });
  writeFileSync(`${guardianConfigFile(ctx.home)}.tmp`, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  renameSync(`${guardianConfigFile(ctx.home)}.tmp`, guardianConfigFile(ctx.home));
  // The supervision choice as it stands now, if it was never recorded (installs before intents).
  if (!readIntent(ctx.home).supervision) {
    const sup = await new ScheduledTask(supTask, ctx.run).status();
    setIntent(ctx.home, { supervision: sup.installed ? 'on' : 'off' });
  }
  setIntent(ctx.home, { guardian: 'on' });
  const task = new ScheduledTask(gTask, ctx.run);
  await task.install({
    userId: ctx.userId,
    command: gAction.command,
    args: gAction.args,
    description: 'Pocket Agent Guardian: keeps Pocket Agent recoverable',
  });
  // New Guardian code: the running one (old code; the task won't start a second) is stopped first.
  if (changed) {
    const l = await queryLock(ctx.home, 'guardian');
    if (l.state === 'held') await killTree(l.info.pid).catch(() => undefined);
  }
  await task.runNow();
  return cfg;
}

/** Turns the Guardian off: the choice is recorded first, so nothing puts it back. */
export async function removeGuardian(home: string, defaultHome: string, run?: Run): Promise<boolean> {
  setIntent(home, { guardian: 'off' });
  // Its key is removed from the API too (by the caller): it must be registered again when turned on.
  rmSync(guardianRegisteredFile(home), { force: true });
  const removed = await new ScheduledTask(guardianTaskName(home, defaultHome), run)
    .remove()
    .catch(() => false);
  const l = await queryLock(home, 'guardian');
  if (l.state === 'held') await killTree(l.info.pid).catch(() => undefined);
  return removed;
}

/** Removes its files too (disconnect, uninstall). */
export async function uninstallGuardian(home: string, defaultHome: string, run?: Run): Promise<boolean> {
  const removed = await removeGuardian(home, defaultHome, run);
  rmSync(guardianDir(home), { recursive: true, force: true });
  return removed;
}

export async function guardianStatus(
  home: string,
  defaultHome: string,
  run?: Run,
): Promise<{
  intent: 'on' | 'off' | undefined;
  task: { installed: boolean; status?: string };
  process: LockState;
  config: GuardianConfig | null;
}> {
  return {
    intent: readIntent(home).guardian,
    task: await new ScheduledTask(guardianTaskName(home, defaultHome), run).status(),
    process: await queryLock(home, 'guardian'),
    config: readGuardianConfig(home),
  };
}

/**
 * The supervisor's half of the mutual watch: if the user turned the Guardian on and its task is
 * gone (deleted by accident, a cleanup tool), put the task back and start it. Never its code,
 * never its process, and never when the Guardian was turned off.
 */
export async function ensureGuardianTask(
  home: string,
  run?: Run,
): Promise<'ok' | 'off' | 'restored' | 'no-config' | 'refused'> {
  if (readIntent(home).guardian !== 'on') return 'off';
  const cfg = readGuardianConfig(home);
  if (!cfg || !existsSync(cfg.guardianAction.args[2] ?? '')) return 'no-config';
  const task = new ScheduledTask(cfg.guardianTask, run);
  if ((await task.status()).installed) return 'ok';
  // Only an action the Guardian itself would write: a tampered guardian.json registers nothing.
  if (!checkTaskAction(cfg.guardianAction, cfg).ok) return 'refused';
  await task.install({
    userId: cfg.userId,
    command: cfg.guardianAction.command,
    args: cfg.guardianAction.args,
    description: 'Pocket Agent Guardian: keeps Pocket Agent recoverable',
  });
  await task.runNow();
  return 'restored';
}
