import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureGuardianTask } from '../src/guardian/install.js';
import { guardianConfigFile, guardianSlotDir } from '../src/guardian/paths.js';
import { currentRuntimeNodePath, guardianRuntimeFile, taskTrust } from '../src/guardian/trust.js';
import { runtimeLayout } from '../src/guardian/repairs.js';
import { readIntent, setIntent } from '../src/intent.js';
import type { Run } from '../src/scheduled-task.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A fake schtasks.exe: a set of task names, and every call made. */
function schtasks(installed: Set<string>) {
  const calls: string[] = [];
  const run: Run = async (_cmd, args) => {
    calls.push(args.slice(0, 2).join(' '));
    const name = args[args.indexOf('/TN') + 1]!;
    if (args[0] === '/Query')
      return installed.has(name)
        ? { code: 0, stdout: '<Command>c</Command>', stderr: '' }
        : { code: 1, stdout: '', stderr: '' };
    if (args[0] === '/Create') installed.add(name);
    if (args[0] === '/Delete') installed.delete(name);
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

function home() {
  const h = mkdtempSync(path.join(os.tmpdir(), 'pa-guardian-inst-'));
  dirs.push(h);
  const script = path.join(guardianSlotDir(h, 'a'), 'guardian.js');
  mkdirSync(path.dirname(script), { recursive: true });
  writeFileSync(script, '// guardian');
  writeFileSync(
    guardianConfigFile(h),
    JSON.stringify({
      schema: 1,
      slot: 'a',
      version: 't',
      home: h,
      nodePath: process.execPath,
      prefix: h,
      userId: 'PC\\me',
      supervisorTask: 'Pocket Agent t',
      guardianTask: 'Pocket Agent Guardian t',
      guardianAction: {
        command: path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'conhost.exe'),
        args: ['--headless', process.execPath, script, '--home', h],
      },
      supervisorAction: { command: 'conhost.exe', args: [] },
    }),
  );
  return h;
}

describe("the supervisor's half of the watch: the Guardian's task", () => {
  it('puts a missing Guardian task back and starts it, when the user turned the Guardian on', async () => {
    const h = home();
    setIntent(h, { guardian: 'on' });
    const fake = schtasks(new Set());
    expect(await ensureGuardianTask(h, fake.run)).toBe('restored');
    expect(fake.calls).toContain('/Create /TN');
    expect(fake.calls).toContain('/Run /TN');
    expect(await ensureGuardianTask(h, fake.run)).toBe('ok'); // there now: nothing more
  });
  it('never when the Guardian was turned off (or never turned on)', async () => {
    const h = home();
    const fake = schtasks(new Set());
    expect(await ensureGuardianTask(h, fake.run)).toBe('off');
    setIntent(h, { guardian: 'off' });
    expect(await ensureGuardianTask(h, fake.run)).toBe('off');
    expect(fake.calls).toEqual([]);
  });
  it("puts back a native (Go) Guardian's task: guardian.exe --home <home>, no node", async () => {
    const h = home();
    setIntent(h, { guardian: 'on' });
    const exe = path.join(guardianSlotDir(h, 'b'), 'guardian.exe');
    const cfgFile = guardianConfigFile(h);
    const cfg = JSON.parse(readFileSync(cfgFile, 'utf8')) as Record<string, unknown>;
    cfg['guardianAction'] = { command: exe, args: ['--home', h] };
    writeFileSync(cfgFile, JSON.stringify(cfg));
    const fake = schtasks(new Set());
    expect(await ensureGuardianTask(h, fake.run)).toBe('no-config'); // the binary is not there yet
    mkdirSync(path.dirname(exe), { recursive: true });
    writeFileSync(exe, 'MZ');
    expect(await ensureGuardianTask(h, fake.run)).toBe('restored');
    // Anything else in a slot named guardian.exe is not enough: the arguments are exact.
    cfg['guardianAction'] = { command: exe, args: ['--home', h, '--debug'] };
    writeFileSync(cfgFile, JSON.stringify(cfg));
    expect(await ensureGuardianTask(h, schtasks(new Set()).run)).toBe('refused');
  });
  it('a node under <home>\runtime is trusted only as the runtime recorded in runtime.json', () => {
    const h = home();
    const rt = path.join(
      h,
      ...runtimeLayout({ node: '24.12.0', platform: 'win32', arch: 'x64' }).nodePath.split('/'),
    );
    expect(currentRuntimeNodePath(h)).toBeNull();
    expect(taskTrust({ nodePath: rt, home: h }).runtimeNodePath).toBeNull();
    mkdirSync(path.dirname(guardianRuntimeFile(h)), { recursive: true });
    const write = (current: unknown) =>
      writeFileSync(guardianRuntimeFile(h), JSON.stringify({ current, previous: null }));
    write({ node: '24.12.0', platform: 'win32', arch: 'x64', dir: 'elsewhere', sha256: 'x' });
    expect(currentRuntimeNodePath(h)).toBe(rt); // computed from node/platform/arch, never the file's dir
    const linux = runtimeLayout({ node: '24.12.0', platform: 'linux', arch: 'arm64' }).nodePath;
    write({ node: '24.12.0', platform: 'linux', arch: 'arm64' });
    expect(currentRuntimeNodePath(h)).toBe(path.join(h, ...linux.split('/')));
    for (const bad of [
      null,
      'x',
      { node: 'v24.12.0', platform: 'win32', arch: 'x64' },
      { node: '24.12.0', platform: 'win', arch: 'x64' },
      { node: '24.12.0', platform: 'win32', arch: 'ia32' },
      { node: '../../x', platform: 'win32', arch: 'x64' },
    ]) {
      write(bad);
      expect(currentRuntimeNodePath(h)).toBeNull();
    }
    writeFileSync(guardianRuntimeFile(h), '{not json');
    expect(currentRuntimeNodePath(h)).toBeNull();
  });
  it('choices are recorded and kept independently', () => {
    const h = home();
    setIntent(h, { supervision: 'on' });
    setIntent(h, { guardian: 'off' });
    expect(readIntent(h)).toMatchObject({ supervision: 'on', guardian: 'off' });
  });
});
