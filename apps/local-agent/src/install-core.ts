// The one way the installed runtime package is replaced, shared by `pocket-agent update` (cli.ts)
// and the Guardian's reinstall/update repairs (guardian/repairs.ts). Node built-ins only: it is
// part of the Guardian's frozen bundle.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { forOlderRuntime, pauseStarts, resumeStarts } from './desired-state.js';
import { InstanceLock } from './instance-lock.js';

export const ANOTHER_UPDATE_RUNNING =
  'Another update or a recovery is changing Pocket Agent right now; nothing was changed. Try again in a few minutes.';

export interface SafeInstallOptions {
  home: string;
  /** The npm prefix the package is installed into (its backups and command shims are there too). */
  prefix: string;
  /** The package folder; by default <prefix>/node_modules/@mrcodium/pocket-agent. */
  pkgDir?: string;
  nodePath: string;
  /** npm's own entry point (node runs it; no shell). Found next to node when not given. */
  npmCli?: string;
  /** What to install: a package spec, or the path of a tarball already verified by the caller. */
  spec: string;
  /** The version the installed cli.js must answer `--version` with; '' accepts any version. */
  expectVersion: string;
  /** An npm registry for `install` (metadata is never needed for a tarball, but set for safety). */
  npmRegistry?: string;
  log: (msg: string) => void;
  /** Whether this process already holds the `update` lock (then it is not taken again). */
  lockHeld?: boolean;
  /** What the lock says about its holder (the updating CLI's version). */
  lockVersion?: string;
  /**
   * Stops the running agent (true: its chats in session hosts keep running). Throws when it won't
   * stop: then nothing is changed. Without it, the caller made sure nothing runs from the package.
   */
  stopAgent?: (keepChats: boolean) => Promise<unknown>;
  /** Runs npm itself (cli.ts shows npm's output through the shell's npm). Resolves with the exit code. */
  npmInstall?: (spec: string) => Promise<number>;
  /**
   * Starts the agent again: with the version just installed, or null for the one put back.
   * Without it, whoever supervises the agent starts it once starts resume.
   */
  startAgent?: (version: string | null, restart: boolean) => Promise<unknown>;
  /** True once the new version is online; false puts the previous one back. */
  waitOnline?: (version: string) => Promise<boolean>;
  /** How long `--version` may take (a cold start on a slow disk). */
  versionTimeoutMs?: number;
  /** Appended to the message when the new version never came online (where to look). */
  notOnlineHint?: string;
}

export interface SafeInstallResult {
  ok: boolean;
  /** The version that answers now (the new one, or the one put back). */
  version: string;
  message: string;
}

/**
 * rename(), retried on Windows while something holds a file in the folder for a moment (a virus
 * scanner or the indexer reading a freshly installed file: EPERM, EACCES, EBUSY), as graceful-fs
 * does for npm. Not retried when the target exists (that is not transient) or on other systems.
 * A lasting holder (a process whose current folder is inside) still fails, after `budgetMs`.
 */
export async function renameRetrying(
  from: string,
  to: string,
  o: {
    budgetMs?: number;
    platform?: NodeJS.Platform;
    rename?: (from: string, to: string) => Promise<void>;
    sleep?: (ms: number) => Promise<void>;
    exists?: (file: string) => boolean;
  } = {},
): Promise<void> {
  const doRename = o.rename ?? rename;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const exists = o.exists ?? existsSync;
  const budget = o.budgetMs ?? 15_000;
  let waited = 0;
  for (let delay = 50; ; delay = Math.min(delay * 2, 1_000)) {
    try {
      return await doRename(from, to);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if ((o.platform ?? process.platform) !== 'win32' || !transient || waited >= budget || exists(to))
        throw e;
      await sleep(delay);
      waited += delay;
    }
  }
}

/** The package folder and its command shims for an npm prefix (shims only on Windows). */
export function installPaths(
  prefix: string,
  pkgDir = path.join(prefix, 'node_modules', '@mrcodium', 'pocket-agent'),
) {
  return {
    pkgDir,
    cliPath: path.join(pkgDir, 'dist', 'cli.js'),
    shims:
      process.platform === 'win32'
        ? ['pocket-agent', 'pocket-agent.cmd', 'pocket-agent.ps1'].map((n) => path.join(prefix, n))
        : [],
  };
}

/** Where npm's own entry point is for a node binary (a standard install; Windows and POSIX layouts). */
export function findNpmCli(nodePath: string): string | null {
  const dir = path.dirname(nodePath);
  for (const c of [
    path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ])
    if (existsSync(c)) return c;
  return null;
}

/** `node cli.js --version`, or '' when it does not answer. */
export function installedVersion(nodePath: string, cliPath: string, timeoutMs = 60_000): Promise<string> {
  if (!existsSync(cliPath)) return Promise.resolve('');
  return new Promise((resolve) =>
    execFile(nodePath, [cliPath, '--version'], { windowsHide: true, timeout: timeoutMs }, (e, out) =>
      resolve(e ? '' : String(out).trim()),
    ),
  );
}

/** `node npm-cli.js install -g <spec> --prefix <prefix>` (no shell); resolves with the exit code. */
export function npmCliInstall(opts: {
  nodePath: string;
  npmCli: string;
  spec: string;
  prefix: string;
  registry?: string;
  log?: (msg: string) => void;
}): Promise<number> {
  const args = [
    opts.npmCli,
    'install',
    '-g',
    opts.spec,
    '--prefix',
    opts.prefix,
    '--no-fund',
    '--no-audit',
    '--loglevel=error',
    // A tarball verified against the manifest brings code, never a script run at install time.
    '--ignore-scripts',
    ...(opts.registry ? [`--registry=${opts.registry}`] : []),
  ];
  return new Promise((resolve) =>
    execFile(
      opts.nodePath,
      args,
      {
        windowsHide: true,
        timeout: 15 * 60_000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, npm_config_update_notifier: 'false' },
      },
      (e, _out, err) => {
        const code = e
          ? typeof (e as { code?: unknown }).code === 'number'
            ? (e as { code: number }).code
            : 1
          : 0;
        if (code !== 0 && opts.log) opts.log(`npm exited with ${code}: ${String(err).trim().slice(0, 500)}`);
        resolve(code);
      },
    ),
  );
}

/**
 * Replaces the installed version with `spec`, never leaving the PC without one that runs:
 * - one change to the install at a time (the `update` lock, also taken by the Guardian's rollback);
 * - nothing starts the agent while files are replaced (the supervisor is paused);
 * - the running agent is stopped first; if it won't stop, nothing is changed;
 * - the current install is moved aside (one rename, same folder), not overwritten;
 * - the new install must answer `--version` (with the expected version) before it is kept;
 * - if asked to, it must then come online, else the previous install is put back.
 */
export async function safeInstallPackage(o: SafeInstallOptions): Promise<SafeInstallResult> {
  if (o.lockHeld) return safeInstallLocked(o);
  const got = await InstanceLock.acquire(o.home, 'update', o.lockVersion ?? o.expectVersion ?? 'install');
  if (!('lock' in got)) return { ok: false, version: '', message: ANOTHER_UPDATE_RUNNING };
  try {
    return await safeInstallLocked(o);
  } finally {
    got.lock.release();
  }
}

async function safeInstallLocked(o: SafeInstallOptions): Promise<SafeInstallResult> {
  const { pkgDir, cliPath, shims } = installPaths(o.prefix, o.pkgDir);
  let backup = `${pkgDir}.previous`;
  const version = () => installedVersion(o.nodePath, cliPath, o.versionTimeoutMs);
  const start = (v: string | null, restart = false) => o.startAgent?.(v, restart) ?? Promise.resolve();
  // npm's command shims (Windows: <prefix>\pocket-agent[.cmd|.ps1]) move with the package: npm
  // refuses to replace shims whose package is gone (EEXIST, seen on 25 Dec 2026).
  const shimsAside = async () => {
    for (const f of shims) if (existsSync(f)) await renameRetrying(f, `${f}.previous`);
  };
  const shimsBack = async () => {
    for (const f of shims) {
      if (!existsSync(`${f}.previous`)) continue;
      await rm(f, { force: true }).catch(() => undefined);
      await renameRetrying(`${f}.previous`, f).catch(() => undefined);
    }
  };
  const restore = async () => {
    // Never remove the install without the backup to put back.
    if (!existsSync(backup)) return version();
    await rm(pkgDir, { recursive: true, force: true }).catch(() => undefined);
    await renameRetrying(backup, pkgDir);
    await shimsBack();
    return version();
  };
  const install = o.npmInstall
    ? o.npmInstall
    : (spec: string) => {
        const npmCli = o.npmCli ?? findNpmCli(o.nodePath);
        if (!npmCli) {
          o.log('npm not found next to node');
          return Promise.resolve(127);
        }
        return npmCliInstall({
          nodePath: o.nodePath,
          npmCli,
          spec,
          prefix: o.prefix,
          ...(o.npmRegistry ? { registry: o.npmRegistry } : {}),
          log: o.log,
        });
      };

  // A "stop" that keeps chats, recorded so that whatever version ends up installed reads it as
  // stopped (the new one is only known once installed; see desired-state.ts).
  if (forOlderRuntime(o.home)) o.log('the stop (chats kept) is recorded so that any version reads it');
  pauseStarts(o.home, 15 * 60_000);
  let installed: string;
  try {
    try {
      // Chats in session hosts keep running through the update.
      await o.stopAgent?.(true);
    } catch (e) {
      resumeStarts(o.home);
      await start(null).catch(() => undefined);
      return {
        ok: false,
        version: await version(),
        message: `Could not stop the running agent, so nothing was changed: ${(e as Error).message}`,
      };
    }
    await rm(backup, { recursive: true, force: true }).catch(() => undefined);
    // An older backup still in use (Claude Code of a chat in a session host runs from it): kept,
    // and this one goes beside it.
    if (existsSync(backup)) backup = `${pkgDir}.previous-${Date.now()}`;
    for (const f of shims) await rm(`${f}.previous`, { force: true }).catch(() => undefined);
    try {
      await renameRetrying(pkgDir, backup);
      await shimsAside().catch(async (e: Error) => {
        await renameRetrying(backup, pkgDir);
        throw e;
      });
    } catch (e) {
      resumeStarts(o.home);
      await start(null).catch(() => undefined);
      return {
        ok: false,
        version: await version(),
        message: `Could not set the current version aside (${(e as Error).message}); nothing was changed.`,
      };
    }
    o.log(`installing ${o.spec} into ${o.prefix}`);
    // Twice at most: a virus scanner holding a fresh file can fail the first attempt.
    let code = 1;
    installed = '';
    for (let attempt = 0; attempt < 2 && (code !== 0 || !installed); attempt++) {
      code = await install(o.spec);
      installed = code === 0 ? await version() : '';
    }
    if (code !== 0 || !installed || (o.expectVersion && installed !== o.expectVersion)) {
      const back = await restore();
      resumeStarts(o.home);
      await start(null).catch(() => undefined);
      return {
        ok: false,
        version: back,
        message: `The update failed (${code !== 0 ? `npm exited with code ${code}` : `the new version did not run: ${installed || 'no answer'}`}); ${back ? `version ${back}` : 'the previous version'} was put back.`,
      };
    }
  } finally {
    resumeStarts(o.home);
  }
  await start(installed, true).catch(() => undefined);
  if (!o.waitOnline)
    return {
      ok: true,
      version: installed,
      message: `Installed ${installed}. (The previous version is kept in ${backup}.)`,
    };
  if (await o.waitOnline(installed).catch(() => false))
    return {
      ok: true,
      version: installed,
      message: `Updated to ${installed} and reconnected. (The previous version is kept in ${backup}.)`,
    };
  // The new version runs but never came online: put the previous one back.
  await o.stopAgent?.(false).catch(() => undefined);
  const back = await restore().catch(() => '');
  await start(null, true).catch(() => undefined);
  return {
    ok: false,
    version: back,
    message: `Version ${installed} did not come online within two minutes; ${back ? `version ${back}` : 'the previous version'} was put back.${o.notOnlineHint ? ` ${o.notOnlineHint}` : ''}`,
  };
}
