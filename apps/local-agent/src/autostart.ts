import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * Starts the agent when the user signs in to Windows, via the per-user "Run" registry key
 * (HKCU — no administrator rights, removed cleanly by `autostart disable`). Other platforms are not
 * supported yet.
 */
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const AUTOSTART_VALUE = 'PocketAgent';

/** The Run value for a state directory: the default one keeps the historic name. */
export function autostartValueName(home: string, defaultHome: string): string {
  const norm = (p: string) => path.resolve(p).toLowerCase();
  if (norm(home) === norm(defaultHome)) return AUTOSTART_VALUE;
  return `PocketAgent-${createHash('sha256').update(norm(home)).digest('hex').slice(0, 8)}`;
}

export type Runner = (cmd: string, args: string[]) => Promise<{ code: number; stdout: string }>;

const run: Runner = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true }, (err, stdout) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout) });
    });
  });

export const autostartSupported = (platform = process.platform) => platform === 'win32';

/**
 * The command Windows runs at sign-in. node.exe is a console program, so Windows would open a
 * terminal window for it (for the moment it takes to start the hidden agent): a window flashing at
 * every sign-in. A headless console host runs it with no window at all.
 */
export function autostartCommand(
  nodePath: string,
  cliPath: string,
  systemRoot = process.env['SystemRoot'] ?? 'C:\\Windows',
): string {
  const conhost = `${systemRoot.replace(/[\\/]+$/, '')}\\System32\\conhost.exe`;
  return `"${conhost}" --headless "${nodePath}" "${cliPath}" start --background`;
}

/** An entry written by an older version (node.exe run directly, so its window flashed at sign-in). */
export const windowedAutostart = (registered: string | null): boolean =>
  !!registered && !/conhost\.exe"?\s+--headless\b/i.test(registered);

export async function enableAutostart(command: string, runner: Runner = run, name = AUTOSTART_VALUE) {
  const r = await runner('reg', ['add', RUN_KEY, '/v', name, '/t', 'REG_SZ', '/d', command, '/f']);
  if (r.code !== 0) throw new Error('Could not register Pocket Agent to start at sign-in.');
}

export async function disableAutostart(runner: Runner = run, name = AUTOSTART_VALUE): Promise<boolean> {
  if (!(await autostartCommandRegistered(runner, name))) return false;
  const r = await runner('reg', ['delete', RUN_KEY, '/v', name, '/f']);
  if (r.code !== 0) throw new Error('Could not remove the sign-in entry.');
  return true;
}

/** The registered command, or null. */
export async function autostartCommandRegistered(runner: Runner = run, name = AUTOSTART_VALUE) {
  const r = await runner('reg', ['query', RUN_KEY, '/v', name]);
  if (r.code !== 0) return null;
  const line = r.stdout.split(/\r?\n/).find((l) => l.trim().startsWith(name));
  const m = line?.match(/REG_SZ\s+(.*)$/);
  return m ? m[1]!.trim() : null;
}
