import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * Which shell a `pocket-agent shell` command is written for. An agent on Windows may write bash
 * (OpenCode runs Git Bash) or PowerShell (Copilot, Codex); run by cmd.exe, `export X=1 && …`,
 * `./gradlew`, `$VAR` or `/c/Users/…` fail. Without a kind, the platform's own shell runs it
 * (cmd.exe on Windows, /bin/sh elsewhere), as before.
 */
export type ShellKind = 'bash' | 'powershell' | 'cmd';

export const SHELL_KINDS: readonly ShellKind[] = ['bash', 'powershell', 'cmd'];

export function parseShellKind(value: unknown): ShellKind | undefined {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (v === 'bash' || v === 'sh' || v === 'git-bash' || v === 'gitbash') return 'bash';
  if (v === 'powershell' || v === 'pwsh' || v === 'ps') return 'powershell';
  if (v === 'cmd' || v === 'cmd.exe') return 'cmd';
  return undefined;
}

/**
 * The shell `pocket-agent shell` was typed in, from its environment: Git Bash / MSYS set MSYSTEM,
 * and any bash sets SHELL. PowerShell leaves no reliable trace (PSModulePath is set system-wide), so
 * it is only used when asked for.
 */
export function detectShellKind(env: NodeJS.ProcessEnv): ShellKind | undefined {
  if (env['MSYSTEM']) return 'bash';
  const shell = env['SHELL'] ?? '';
  if (/(^|[\\/])(bash|sh|zsh)(\.exe)?$/i.test(shell)) return 'bash';
  return undefined;
}

/**
 * Git for Windows' bash (never C:\Windows\System32\bash.exe, which is WSL: another machine with
 * other paths). Looked for next to git on PATH, then in the usual install folders.
 */
export function findGitBash(
  env: NodeJS.ProcessEnv,
  exists: (p: string) => boolean = existsSync,
): string | null {
  const candidates: string[] = [];
  for (const dir of (env['PATH'] ?? env['Path'] ?? '').split(';')) {
    const d = dir.trim();
    if (!d) continue;
    // …\Git\cmd or …\Git\bin or …\Git\usr\bin on PATH: bash is in …\Git\bin.
    const m = /^(.*[\\/]Git)[\\/](?:cmd|bin|mingw64[\\/]bin|usr[\\/]bin)[\\/]?$/i.exec(d);
    if (m) candidates.push(path.win32.join(m[1]!, 'bin', 'bash.exe'));
  }
  for (const base of [env['ProgramFiles'], env['ProgramW6432'], env['ProgramFiles(x86)']])
    if (base) candidates.push(path.win32.join(base, 'Git', 'bin', 'bash.exe'));
  if (env['LOCALAPPDATA'])
    candidates.push(path.win32.join(env['LOCALAPPDATA'], 'Programs', 'Git', 'bin', 'bash.exe'));
  return candidates.find((p) => !/[\\/]System32[\\/]/i.test(p) && exists(p)) ?? null;
}

/** How to start `command` in `kind`: a program and its arguments, or the platform shell (`shell: true`). */
export function shellLaunch(
  command: string,
  kind: ShellKind | undefined,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  exists?: (p: string) => boolean,
): { file: string; args: string[]; shell: boolean; note?: string } {
  const win = platform === 'win32';
  if (kind === 'bash') {
    if (!win) return { file: 'bash', args: ['-c', command], shell: false };
    const bash = findGitBash(env, exists);
    if (bash) return { file: bash, args: ['-c', command], shell: false };
    return {
      file: command,
      args: [],
      shell: true,
      note: 'Git Bash was not found on this PC, so this bash command runs in cmd.exe.',
    };
  }
  if (kind === 'powershell')
    return {
      file: win ? 'powershell.exe' : 'pwsh',
      args: ['-NoProfile', '-NonInteractive', '-Command', command],
      shell: false,
    };
  return { file: command, args: [], shell: true };
}
