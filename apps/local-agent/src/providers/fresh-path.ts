import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * The PATH as it is now, not as it was when Pocket Agent started. Installing an agent adds its
 * folder to the user's PATH in the registry, which a process started earlier never sees: without
 * this, an agent installed after Pocket Agent started stays "not installed" until it restarts.
 * On Windows the user's and the machine's PATH are read again (at most once a minute); elsewhere
 * it is the process's own.
 */
let cached: { at: number; value: string } | null = null;
const TTL_MS = 60_000;

function regPath(key: string): string[] {
  try {
    const out = execFileSync('reg.exe', ['query', key, '/v', 'Path'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(out);
    if (!m) return [];
    // %USERPROFILE%\bin and the like, as Windows expands them.
    const expanded = m[1]!.replace(/%([^%]+)%/g, (whole, name: string) => process.env[name] ?? whole);
    return expanded
      .split(';')
      .map((d) => d.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function freshPath(now = Date.now()): string {
  const own = process.env['PATH'] ?? process.env['Path'] ?? '';
  if (process.platform !== 'win32') return own;
  if (cached && now - cached.at < TTL_MS) return cached.value;
  const dirs = [
    ...own.split(path.delimiter),
    ...regPath('HKCU\\Environment'),
    ...regPath('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'),
  ].filter(Boolean);
  const seen = new Set<string>();
  const value = dirs
    .filter((d) => {
      const k = d.toLowerCase().replace(/[\\/]+$/, '');
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .join(path.delimiter);
  cached = { at: now, value };
  return value;
}

/**
 * A real program's full path on the current PATH, or null. On Windows only `.exe` counts: `.cmd`
 * shims need a shell, which the agents are never run through.
 */
export function findOnPath(name: string, pathEnv = freshPath()): string | null {
  const exts = process.platform === 'win32' ? ['.exe'] : [''];
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const file = path.join(dir, name + ext);
      if (existsSync(file)) return file;
    }
  }
  return null;
}
