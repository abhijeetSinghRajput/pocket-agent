import { FOLDER_LIST_MAX, folderNameProblem } from '@pocket-agent/protocol';
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { allowedFolder, isBlockedFolder, type FolderEnv } from './folder-access.js';
import type { Policy } from './policy.js';

export interface FolderListing {
  folders: Array<{ name: string; path: string }>;
  truncated: boolean;
  error?: string;
}

/**
 * The folders directly inside `folder`, for browsing from the app. Only a folder the phone may use
 * is listed (folder-access.ts; the PC decides, whatever the backend asked). Hidden folders (".git"),
 * system folders (in `all` mode) and links are left out: a link could lead somewhere not allowed.
 * Names only, never files.
 */
export async function listFolders(policy: Policy, folder: string, env?: FolderEnv): Promise<FolderListing> {
  const allowed = await allowedFolder(policy, folder, env);
  if (!allowed) return { folders: [], truncated: false, error: 'project_not_allowed' };
  let entries;
  try {
    entries = await readdir(allowed.path, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      folders: [],
      truncated: false,
      error: code === 'ENOENT' || code === 'ENOTDIR' ? 'folder_not_found' : 'folder_unreadable',
    };
  }
  const names = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .filter((name) => policy.folderAccess !== 'all' || !isBlockedFolder(path.join(allowed.path, name), env))
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
  return {
    folders: names.slice(0, FOLDER_LIST_MAX).map((name) => ({ name, path: path.join(allowed.path, name) })),
    truncated: names.length > FOLDER_LIST_MAX,
  };
}

/**
 * Makes a new, empty folder `name` directly inside `folder`, from the app's New chat drawer. Only inside a
 * folder the phone may use (the same check as listing), only a plain name (no path, nothing hidden or that
 * Windows refuses), never over something already there.
 */
export async function createFolder(
  policy: Policy,
  folder: string,
  name: string,
  env?: FolderEnv,
): Promise<{ folder?: { name: string; path: string }; error?: string }> {
  const clean = name.trim();
  if (folderNameProblem(clean)) return { error: 'invalid_name' };
  const allowed = await allowedFolder(policy, folder, env);
  if (!allowed) return { error: 'project_not_allowed' };
  const target = path.join(allowed.path, clean);
  // A name that resolves elsewhere (it can't, after the check above) is refused all the same.
  if (path.dirname(target) !== path.resolve(allowed.path)) return { error: 'invalid_name' };
  if (policy.folderAccess === 'all' && isBlockedFolder(target, env)) return { error: 'project_not_allowed' };
  try {
    await mkdir(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return {
      error:
        code === 'EEXIST' ? 'folder_exists' : code === 'ENOENT' ? 'folder_not_found' : 'folder_not_created',
    };
  }
  return { folder: { name: clean, path: target } };
}
