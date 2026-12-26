import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { renameRetrying } from '../src/install-core.js';

const err = (code: string) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
const noSleep = async () => undefined;

describe('renameRetrying (the package folder moved aside while something holds a file for a moment)', () => {
  it('retries EPERM / EACCES / EBUSY on Windows until the rename goes through', async () => {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) {
      let calls = 0;
      await renameRetrying('a', 'b', {
        platform: 'win32',
        sleep: noSleep,
        exists: () => false,
        rename: async () => {
          if (++calls < 4) throw err(code);
        },
      });
      expect(calls).toBe(4);
    }
  });

  it('gives up with the original error once its time is used up (a lasting holder is not hidden)', async () => {
    let calls = 0;
    let waited = 0;
    await expect(
      renameRetrying('a', 'b', {
        platform: 'win32',
        budgetMs: 2_000,
        sleep: async (ms) => void (waited += ms),
        exists: () => false,
        rename: async () => {
          calls++;
          throw err('EPERM');
        },
      }),
    ).rejects.toMatchObject({ code: 'EPERM' });
    expect(calls).toBeGreaterThan(1);
    expect(waited).toBeGreaterThanOrEqual(2_000);
    expect(waited).toBeLessThan(3_100);
  });

  it('never retries when the target exists, another error, or off Windows', async () => {
    const once = async (o: Parameters<typeof renameRetrying>[2], e: Error) => {
      let calls = 0;
      await expect(
        renameRetrying('a', 'b', {
          sleep: noSleep,
          ...o,
          rename: async () => {
            calls++;
            throw e;
          },
        }),
      ).rejects.toBe(e);
      return calls;
    };
    expect(await once({ platform: 'win32', exists: () => true }, err('EPERM'))).toBe(1);
    expect(await once({ platform: 'win32', exists: () => false }, err('ENOENT'))).toBe(1);
    expect(await once({ platform: 'linux', exists: () => false }, err('EACCES'))).toBe(1);
  });
});

describe.skipIf(process.platform !== 'win32')('renameRetrying on a real folder (Windows)', () => {
  let root = '';
  let holder: ReturnType<typeof spawn> | null = null;
  afterEach(() => {
    holder?.kill();
    holder = null;
    for (let i = 0; i < 20 && root && existsSync(root); i++) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch {
        /* the holder is still ending */
      }
    }
  });

  it('a process whose current folder is inside still fails it (EPERM), after the retries', async () => {
    root = mkdtempSync(path.join(os.tmpdir(), 'pa-rename-'));
    const pkg = path.join(root, 'pocket-agent');
    mkdirSync(path.join(pkg, 'dist'), { recursive: true });
    holder = spawn(process.execPath, ['-e', 'setTimeout(()=>{},20000)'], {
      cwd: path.join(pkg, 'dist'),
      stdio: 'ignore',
    });
    await new Promise((r) => setTimeout(r, 800));
    const t0 = Date.now();
    await expect(renameRetrying(pkg, `${pkg}.previous`, { budgetMs: 500 })).rejects.toMatchObject({
      code: 'EPERM',
    });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(400);
    expect(existsSync(pkg)).toBe(true);
  });

  it('goes through once the holder lets go within the time', async () => {
    root = mkdtempSync(path.join(os.tmpdir(), 'pa-rename-'));
    const pkg = path.join(root, 'pocket-agent');
    mkdirSync(path.join(pkg, 'dist'), { recursive: true });
    holder = spawn(process.execPath, ['-e', 'setTimeout(()=>{},700)'], {
      cwd: path.join(pkg, 'dist'),
      stdio: 'ignore',
    });
    await new Promise((r) => setTimeout(r, 300));
    await renameRetrying(pkg, `${pkg}.previous`, { budgetMs: 10_000 });
    expect(existsSync(`${pkg}.previous`)).toBe(true);
    expect(existsSync(pkg)).toBe(false);
  });
});
