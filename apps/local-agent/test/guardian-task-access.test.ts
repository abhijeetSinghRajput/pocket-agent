import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeGuardian } from '../src/guardian/install.js';
import { guardianRegisteredFile } from '../src/guardian/identity.js';
import { readIntent, setIntent } from '../src/intent.js';
import { ScheduledTask, TaskAccessDeniedError, type Run } from '../src/scheduled-task.js';

// 2 Jan 2027: the Guardian's task had been created from an elevated SSH session, so it belonged to
// Administrators. From a normal session `guardian off` printed "Guardian off" while the task stayed
// (the removal error was swallowed), and `guardian on` failed with schtasks' bare "Access is denied".

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** schtasks.exe for a task this session can read but not change (owned by Administrators). */
function adminOwnedTask(): { run: Run; calls: string[] } {
  const calls: string[] = [];
  const run: Run = async (_cmd, args) => {
    calls.push(args[0]!);
    if (args[0] === '/Query') return { code: 0, stdout: '<Command>guardian</Command>', stderr: '' };
    if (args[0] === '/Delete' || args[0] === '/Create') return { code: 1, stdout: '', stderr: 'ERROR: Access is denied.\r\n' };
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

function home(): string {
  const h = mkdtempSync(path.join(os.tmpdir(), 'pa-guardian-access-'));
  dirs.push(h);
  mkdirSync(path.join(h, 'guardian'), { recursive: true });
  return h;
}

describe('a Guardian task this session may not change', () => {
  it('guardian off reports it (no false "off"), after turning the Guardian off and dropping its key file', async () => {
    const h = home();
    setIntent(h, { guardian: 'on' });
    mkdirSync(path.dirname(guardianRegisteredFile(h)), { recursive: true });
    writeFileSync(guardianRegisteredFile(h), 'registered');
    const { run, calls } = adminOwnedTask();
    const err = await removeGuardian(h, path.join(h, 'other-default-home'), run).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TaskAccessDeniedError);
    expect((err as Error).message).toMatch(/belongs to an administrator/);
    expect((err as Error).message).toMatch(/schtasks \/Delete \/TN "Pocket Agent Guardian[^"]*" \/F/);
    expect((err as Error).message).toMatch(/normal \(not elevated\) session/);
    expect(calls).toContain('/Delete');
    // Still off, safely: a Guardian the task starts reads the intent and exits; no key left behind.
    expect(readIntent(h).guardian).toBe('off');
    expect(existsSync(guardianRegisteredFile(h))).toBe(false);
  });

  it('replacing the task says why and how, instead of the bare "Access is denied"', async () => {
    const { run } = adminOwnedTask();
    const task = new ScheduledTask('Pocket Agent Guardian', run);
    const err = await task.install({ userId: 'PC\\user', command: 'guardian.exe', args: [], description: 'x' }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(TaskAccessDeniedError);
    expect((err as Error).message).not.toMatch(/^Task Scheduler refused the task/);
    expect((err as Error).message).toMatch(/can't replace it/);
  });

  it('other failures keep their own message', async () => {
    const run: Run = async (_cmd, args) =>
      args[0] === '/Create'
        ? { code: 1, stdout: '', stderr: 'ERROR: The task XML is malformed.' }
        : { code: 0, stdout: '', stderr: '' };
    const err = await new ScheduledTask('T', run)
      .install({ userId: 'PC\\user', command: 'c', args: [], description: 'x' })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).not.toBeInstanceOf(TaskAccessDeniedError);
    expect((err as Error).message).toBe('Task Scheduler refused the task: ERROR: The task XML is malformed.');
  });

  it('a task that is simply not there is still fine', async () => {
    const run: Run = async () => ({ code: 1, stdout: '', stderr: 'ERROR: The system cannot find the file specified.' });
    const h = home();
    await expect(removeGuardian(h, path.join(h, 'x'), run)).resolves.toBe(false);
    expect(readIntent(h).guardian).toBe('off');
  });
});
