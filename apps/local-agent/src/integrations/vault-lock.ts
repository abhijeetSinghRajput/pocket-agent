import { spawn } from 'node:child_process';
import { mkdir, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// The OS releases FileShare.None when the helper exits, including when its parent dies and stdin closes.
// Never delete this lock file or steal a lock based on its age: an active writer may be paused.
const WINDOWS_LOCK = `
$ErrorActionPreference = 'Stop'
$lockPath = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
$deadline = [DateTime]::UtcNow.AddSeconds(90)
$handle = $null
try {
  while ($null -eq $handle) {
    try { $handle = [IO.File]::Open($lockPath, 'OpenOrCreate', 'ReadWrite', 'None') }
    catch [IO.IOException] {
      if ([DateTime]::UtcNow -ge $deadline) { throw 'Vault is busy. Try again.' }
      Start-Sleep -Milliseconds 25
    }
  }
  [Console]::WriteLine('locked')
  [Console]::Out.Flush()
  [void][Console]::ReadLine()
} finally { if ($null -ne $handle) { $handle.Dispose() } }
`;

export async function withVaultLock<T>(
  file: string,
  work: (assertHeld: () => void) => Promise<T>,
): Promise<T> {
  await mkdir(path.dirname(file), { recursive: true });
  if (process.platform !== 'win32') {
    // Unsupported PC platforms: fail closed on an abandoned directory, never reclaim a live lock.
    const lock = `${file}.lockdir`;
    const deadline = Date.now() + 90_000;
    for (;;) {
      try {
        await mkdir(lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (Date.now() >= deadline) throw new Error('Vault is busy. Try again.', { cause: error });
        await delay(25);
      }
    }
    try {
      return await work(() => undefined);
    } finally {
      await rmdir(lock);
    }
  }
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_LOCK], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let alive = true;
  let release = false;
  child.stderr.resume(); // Never surface helper output (only a fixed safe error).
  child.stdin.on('error', () => undefined);
  const exited = new Promise<void>((resolve) =>
    child.once('close', () => {
      alive = false;
      resolve();
    }),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('locked')) resolve();
      });
      child.once('error', () => {
        alive = false;
        reject(new Error('Could not lock the credential vault'));
      });
      child.once('exit', () => {
        alive = false;
        if (!release) reject(new Error('Could not lock the credential vault'));
      });
      child.stdin.write(Buffer.from(path.resolve(`${file}.lock`), 'utf8').toString('base64') + '\n');
    });
    return await work(() => {
      if (!alive) throw new Error('Credential vault lock was lost; retry the operation');
    });
  } finally {
    release = true;
    child.stdin.end('\n');
    await exited;
  }
}
