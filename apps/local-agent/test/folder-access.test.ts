import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { allowedFolder, folderRoots, isBlockedFolder, type FolderEnv } from '../src/folder-access.js';
import { listFolders } from '../src/folders.js';
import type { Policy } from '../src/policy.js';

const win: FolderEnv = { platform: 'win32', home: String.raw`C:\Users\me` };
const mac: FolderEnv = { platform: 'darwin', home: '/Users/me' };
const linux: FolderEnv = { platform: 'linux', home: '/home/me' };

const policy = (folderAccess: Policy['folderAccess'], projects: Policy['projects'] = []): Policy => ({
  projects,
  folderAccess,
  observedInstructions: false,
  shareAttachments: false,
  remoteApproval: false,
});

describe('isBlockedFolder', () => {
  it('allows normal folders on any drive and in home (Windows)', () => {
    for (const p of [
      'C:\\',
      'D:\\',
      String.raw`C:\Users\me`,
      String.raw`C:\Users\me\Desktop\app`,
      String.raw`D:\work\api`,
      String.raw`C:\Users`,
    ])
      expect(isBlockedFolder(p, win), p).toBe(false);
  });

  it('blocks system, app data, hidden and non-drive paths (Windows)', () => {
    for (const p of [
      String.raw`C:\Windows`,
      String.raw`C:\windows\System32`,
      String.raw`C:\Program Files\x`,
      String.raw`C:\Program Files (x86)`,
      String.raw`C:\ProgramData`,
      String.raw`D:\$Recycle.Bin`,
      String.raw`D:\System Volume Information`,
      String.raw`C:\Users\me\AppData\Roaming`,
      String.raw`c:\users\ME\appdata`,
      String.raw`C:\Users\me\.ssh`,
      String.raw`C:\Users\me\work\.git`,
      String.raw`\\server\share\x`,
      String.raw`\\?\C:\x`,
    ])
      expect(isBlockedFolder(p, win), p).toBe(true);
  });

  it('blocks system and hidden folders on macOS / Linux, not home or mounts', () => {
    expect(isBlockedFolder('/Users/me/code', mac)).toBe(false);
    expect(isBlockedFolder('/Volumes/ssd/work', mac)).toBe(false);
    expect(isBlockedFolder('/Users/me/Library/Keychains', mac)).toBe(true);
    expect(isBlockedFolder('/System/Library', mac)).toBe(true);
    expect(isBlockedFolder('/etc', linux)).toBe(true);
    expect(isBlockedFolder('/proc/1', linux)).toBe(true);
    expect(isBlockedFolder('/home/me/.config', linux)).toBe(true);
    expect(isBlockedFolder('/mnt/data/proj', linux)).toBe(false);
    expect(isBlockedFolder('/home/me/proj', linux)).toBe(false);
  });
});

describe('allowedFolder', () => {
  const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'pa-access-'));
  // Temp folders sit in AppData on Windows: use a made-up home so that rule doesn't apply here.
  const here: FolderEnv = { platform: process.platform, home: path.join(os.tmpdir(), 'pa-fake-home') };

  it('in all mode: any existing, absolute, unblocked folder', async () => {
    const root = tmp();
    mkdirSync(path.join(root, 'app'));
    expect(await allowedFolder(policy('all'), path.join(root, 'app'), here)).toEqual({
      name: 'app',
      path: path.join(root, 'app'),
    });
  });

  it('in all mode: refuses relative, missing and hidden folders', async () => {
    const root = tmp();
    mkdirSync(path.join(root, '.secret'));
    expect(await allowedFolder(policy('all'), 'relative/dir', here)).toBeUndefined();
    expect(await allowedFolder(policy('all'), '', here)).toBeUndefined();
    expect(await allowedFolder(policy('all'), path.join(root, 'missing'), here)).toBeUndefined();
    expect(await allowedFolder(policy('all'), path.join(root, '.secret'), here)).toBeUndefined();
  });

  it('in all mode: a link is checked where it really leads', async () => {
    const root = tmp();
    mkdirSync(path.join(root, '.hidden'));
    try {
      symlinkSync(path.join(root, '.hidden'), path.join(root, 'innocent'), 'junction');
    } catch {
      return; // links not available here
    }
    expect(await allowedFolder(policy('all'), path.join(root, 'innocent'), here)).toBeUndefined();
  });

  it('in allowed mode: only the project list, as before', async () => {
    const root = tmp();
    mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
    mkdirSync(path.join(root, 'other'));
    const p = policy('allowed', [{ name: 'a', path: path.join(root, 'a') }]);
    expect((await allowedFolder(p, path.join(root, 'a', 'b'), here))?.path).toBe(path.join(root, 'a', 'b'));
    expect(await allowedFolder(p, path.join(root, 'other'), here)).toBeUndefined();
  });

  it('a policy without the field (older tests/files) is treated as allowed-only', async () => {
    const root = tmp();
    const p = { ...policy('allowed'), folderAccess: undefined } as unknown as Policy;
    expect(await allowedFolder(p, root, here)).toBeUndefined();
  });
});

describe('listFolders in all mode', () => {
  it('hides hidden and app-data folders', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'pa-home-'));
    for (const d of ['Desktop', 'AppData', 'Library', '.ssh', 'code']) mkdirSync(path.join(home, d));
    const env: FolderEnv = { platform: process.platform, home };
    const r = await listFolders(policy('all'), home, env);
    const names = r.folders.map((f) => f.name);
    expect(names).toContain('Desktop');
    expect(names).toContain('code');
    expect(names).not.toContain('.ssh');
    expect(names).not.toContain(process.platform === 'win32' ? 'AppData' : 'Library');
  });
});

describe('folderRoots', () => {
  it('starts with home, then drives or top-level folders', async () => {
    const roots = await folderRoots({ platform: process.platform, home: os.homedir() });
    expect(roots[0]).toEqual({ name: 'Home', path: os.homedir() });
    if (process.platform === 'win32') expect(roots.some((r) => r.path === 'C:\\')).toBe(true);
  });
});
