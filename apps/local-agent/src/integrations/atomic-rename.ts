import { rename } from 'node:fs/promises';

/**
 * `rename` for atomic file replacement, retried briefly on Windows' transient sharing errors: replacing a file that
 * another process (the CLI, the agent, an antivirus scan) has open for reading fails with EPERM / EBUSY / EACCES
 * for a moment. Anything else, or still failing after ~1 s, is thrown as before.
 */
export async function renameRetrying(from: string, to: string, attempts = 8): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (i >= attempts - 1 || !['EPERM', 'EBUSY', 'EACCES'].includes(code ?? '')) throw err;
      await new Promise((r) => setTimeout(r, 15 * 2 ** i));
    }
  }
}
