import { describe, expect, it } from 'vitest';
import { detectShellKind, findGitBash, parseShellKind, shellLaunch } from '../src/shell-kind.js';

const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
const only =
  (...paths: string[]) =>
  (p: string) =>
    paths.includes(p);

describe('shell kinds (OpenCode on Git Bash, 2026-12-12)', () => {
  it('reads the names agents use', () => {
    expect(parseShellKind('bash')).toBe('bash');
    expect(parseShellKind('Git-Bash')).toBe('bash');
    expect(parseShellKind('pwsh')).toBe('powershell');
    expect(parseShellKind('cmd.exe')).toBe('cmd');
    expect(parseShellKind('fish')).toBeUndefined();
    expect(parseShellKind(undefined)).toBeUndefined();
  });

  it('knows Git Bash from its environment; says nothing for cmd or PowerShell', () => {
    expect(detectShellKind({ MSYSTEM: 'MINGW64' })).toBe('bash');
    expect(detectShellKind({ SHELL: '/usr/bin/bash' })).toBe('bash');
    expect(detectShellKind({ SHELL: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe' })).toBe('bash');
    expect(
      detectShellKind({ PSModulePath: 'C:\\x', ComSpec: 'C:\\Windows\\system32\\cmd.exe' }),
    ).toBeUndefined();
  });

  it('finds Git for Windows bash next to git on PATH, never WSL bash', () => {
    const env = { PATH: 'C:\\Windows\\System32;D:\\Tools\\Git\\cmd' };
    expect(findGitBash(env, only('D:\\Tools\\Git\\bin\\bash.exe', 'C:\\Windows\\System32\\bash.exe'))).toBe(
      'D:\\Tools\\Git\\bin\\bash.exe',
    );
    expect(findGitBash({ ProgramFiles: 'C:\\Program Files' }, only(GIT_BASH))).toBe(GIT_BASH);
    expect(
      findGitBash({ PATH: 'C:\\Windows\\System32' }, only('C:\\Windows\\System32\\bash.exe')),
    ).toBeNull();
  });

  it('runs bash commands in bash and PowerShell commands in PowerShell; else the platform shell', () => {
    const env = { ProgramFiles: 'C:\\Program Files' };
    expect(shellLaunch('export X=1 && echo $X', 'bash', 'win32', env, only(GIT_BASH))).toEqual({
      file: GIT_BASH,
      args: ['-c', 'export X=1 && echo $X'],
      shell: false,
    });
    expect(shellLaunch('Get-Date', 'powershell', 'win32', env)).toMatchObject({
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', 'Get-Date'],
      shell: false,
    });
    expect(shellLaunch('npm test', undefined, 'win32', env)).toEqual({
      file: 'npm test',
      args: [],
      shell: true,
    });
    expect(shellLaunch('make', 'bash', 'linux', {})).toEqual({
      file: 'bash',
      args: ['-c', 'make'],
      shell: false,
    });
  });

  it('without Git Bash a bash command still runs (in cmd), and says so', () => {
    const r = shellLaunch('ls', 'bash', 'win32', {}, () => false);
    expect(r.shell).toBe(true);
    expect(r.note).toMatch(/Git Bash was not found/);
  });
});
