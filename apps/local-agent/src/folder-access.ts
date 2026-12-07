import { readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isAllowedProject, type Policy } from './policy.js';

/**
 * Which folders the phone may browse and start chats in (enforced here, on the PC).
 *
 * - `allowed`: only the folders on the project list (`pocket-agent projects add`), as before.
 * - `all` (the default): the home folder and every drive, OpenCode-style, except system folders
 *   (Windows, Program Files, AppData, …) and hidden ones (`.git`, `.ssh`). A link or junction is
 *   checked by where it really leads, so it can't reach a blocked folder either.
 */
export type FolderAccess = Policy['folderAccess'];

export interface FolderEnv {
  platform: NodeJS.Platform;
  home: string;
}

const defaultEnv = (): FolderEnv => ({ platform: process.platform, home: os.homedir() });

/** Folders at the top of a Windows drive that hold the system, not projects. */
const WINDOWS_DRIVE_BLOCKED = new Set(
  [
    'windows',
    'program files',
    'program files (x86)',
    'programdata',
    '$recycle.bin',
    'system volume information',
    'recovery',
    'perflogs',
    'config.msi',
    '$windows.~bt',
    '$windows.~ws',
    '$winreagent',
    'msocache',
    'documents and settings',
  ].map((s) => s.toLowerCase()),
);

/** Top-level folders of `/` that hold the system on macOS / Linux. */
const UNIX_ROOT_BLOCKED = new Set([
  'bin',
  'boot',
  'cores',
  'dev',
  'etc',
  'lib',
  'lib32',
  'lib64',
  'libx32',
  'lost+found',
  'private',
  'proc',
  'root',
  'run',
  'sbin',
  'snap',
  'sys',
  'System',
  'Library',
  'tmp',
  'usr',
  'var',
]);

/** Folders directly in the home folder that hold app data and settings, not projects. */
const HOME_BLOCKED: Record<'win32' | 'other', Set<string>> = {
  win32: new Set([
    'appdata',
    'application data',
    'local settings',
    'cookies',
    'nethood',
    'printhood',
    'recent',
    'sendto',
    'start menu',
    'templates',
  ]),
  other: new Set(['Library']),
};

const isWin = (env: FolderEnv) => env.platform === 'win32';
const p = (env: FolderEnv) => (isWin(env) ? path.win32 : path.posix);

/** Same folder? (Windows paths ignore case.) */
function samePath(a: string, b: string, env: FolderEnv): boolean {
  const norm = (x: string) => {
    const r = p(env)
      .resolve(x)
      .replace(/[\\/]+$/, '');
    return isWin(env) ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/**
 * Whether a resolved, absolute path is off-limits in `all` mode: a hidden folder anywhere in it,
 * a system folder at the top of a drive (or of `/`), or app data in the home folder.
 */
export function isBlockedFolder(resolved: string, env: FolderEnv = defaultEnv()): boolean {
  const pp = p(env);
  if (isWin(env)) {
    // Drive paths only (C:\…): no UNC shares or device paths.
    if (!/^[a-zA-Z]:\\/.test(resolved)) return true;
    const parts = resolved.slice(3).split('\\').filter(Boolean);
    if (parts.some((s) => s.startsWith('.') || s.startsWith('$'))) return true;
    if (parts[0] && WINDOWS_DRIVE_BLOCKED.has(parts[0].toLowerCase())) return true;
  } else {
    if (!resolved.startsWith('/')) return true;
    const parts = resolved.split('/').filter(Boolean);
    if (parts.some((s) => s.startsWith('.'))) return true;
    if (parts[0] && UNIX_ROOT_BLOCKED.has(parts[0]) && !isInside(resolved, env.home, env)) return true;
  }
  // App data inside the home folder (AppData, ~/Library).
  if (isInside(resolved, env.home, env) && !samePath(resolved, env.home, env)) {
    const first = pp.relative(env.home, resolved).split(/[\\/]/)[0] ?? '';
    const set = HOME_BLOCKED[isWin(env) ? 'win32' : 'other'];
    if (set.has(isWin(env) ? first.toLowerCase() : first)) return true;
  }
  return false;
}

function isInside(candidate: string, folder: string, env: FolderEnv): boolean {
  const rel = p(env).relative(folder, candidate);
  return rel === '' || (!rel.startsWith('..') && !p(env).isAbsolute(rel));
}

/**
 * The folder the phone asked for, if it may be used: resolved, and in `all` mode an existing
 * folder that isn't blocked (checked again at its real location, after links). Undefined if not.
 */
export async function allowedFolder(
  policy: Policy,
  candidate: string,
  env: FolderEnv = defaultEnv(),
): Promise<{ name: string; path: string } | undefined> {
  if (policy.folderAccess !== 'all') return isAllowedProject(policy, candidate);
  const pp = p(env);
  // A relative path would resolve against wherever the agent runs: refuse it.
  if (!candidate || !pp.isAbsolute(candidate)) return undefined;
  const resolved = pp.resolve(candidate);
  if (isBlockedFolder(resolved, env)) return undefined;
  const st = await stat(resolved).catch(() => null);
  if (!st?.isDirectory()) return undefined;
  const real = await realpath(resolved).catch(() => null);
  if (!real || isBlockedFolder(real, env)) return undefined;
  return { name: pp.basename(resolved) || resolved, path: resolved };
}

/**
 * Where browsing starts in `all` mode (sent to the app as this PC's workspaces): the home folder,
 * then each drive on Windows, or each usable top-level folder of `/` elsewhere (/mnt, /Volumes…).
 */
export async function folderRoots(
  env: FolderEnv = defaultEnv(),
): Promise<Array<{ name: string; path: string }>> {
  const roots = [{ name: 'Home', path: env.home }];
  if (isWin(env)) {
    // A–B are floppy letters; probing them can stall.
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const drive = `${letter}:\\`;
      const st = await stat(drive).catch(() => null);
      if (st?.isDirectory()) roots.push({ name: `${letter}:`, path: drive });
    }
    return roots;
  }
  const entries = await readdir('/', { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const full = `/${e.name}`;
    if (isBlockedFolder(full, env) || isInside(env.home, full, env)) continue;
    roots.push({ name: full, path: full });
  }
  return roots.slice(0, 50);
}
