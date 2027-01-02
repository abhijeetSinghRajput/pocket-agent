import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { guardianTaskName } from '../src/guardian/paths.js';
import { taskName } from '../src/scheduled-task.js';

// deploy-live.ps1 / recover-live.ps1 look up the tasks the agent made by name. They derived the
// names with .NET's GetFullPath, which expands 8.3 short names of existing paths; the agent hashes
// Node's path.resolve. In a home under C:\Users\RUNNER~1 (CI) the names differed: the deploy did
// not find the supervisor task it had just set up, put the old version back and left that task
// behind (1 Jan 2027). This runs each script's own TaskName against the agent's functions.

const SCRIPTS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const DEFAULT_HOME = path.win32.join(process.env['APPDATA'] ?? '', 'PocketAgent');

function taskNameFunction(script: string): string {
  const text = readFileSync(path.join(SCRIPTS, script), 'utf8').replace(/\r\n/g, '\n');
  const start = text.indexOf('\nfunction TaskName(');
  expect(start, `${script}: function TaskName`).toBeGreaterThan(0);
  return text.slice(start + 1, text.indexOf('\n}\n', start) + 2);
}

describe.skipIf(process.platform !== 'win32')('deploy scripts: task names are the agent\'s', () => {
  const homes = [
    DEFAULT_HOME, // the live home: plain names
    DEFAULT_HOME.toUpperCase(),
    'C:\\PROGRA~1\\Common Files', // an existing path written with its 8.3 short name
    'C:\\Program Files\\Common Files',
    path.join(os.tmpdir(), 'pa-rehearse-sup-AbC123', 'home'),
    'C:\\Users\\Some One\\AppData\\Roaming\\PocketAgent-test',
  ];

  it('an 8.3 short name really is in the list (the case that broke)', () => {
    expect(existsSync('C:\\PROGRA~1\\Common Files')).toBe(true);
  });

  for (const script of ['deploy-live.ps1', 'recover-live.ps1']) {
    it(`${script}: TaskName gives the agent's supervisor and Guardian task names`, async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'pa-task-name-'));
      try {
        const ps1 = path.join(dir, 'names.ps1');
        const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
        writeFileSync(
          ps1,
          `$ErrorActionPreference = 'Stop'\n$node = ${q(process.execPath)}\n${taskNameFunction(script)}\n` +
            homes.map((h) => `TaskName 'Pocket Agent' ${q(h)}\nTaskName 'Pocket Agent Guardian' ${q(h)}\n`).join(''),
        );
        const out = await new Promise<string>((resolve, reject) =>
          execFile(
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1],
            { windowsHide: true, timeout: 120_000 },
            (e, o, err) => (e ? reject(new Error(`${e.message}\n${err}`)) : resolve(o)),
          ),
        );
        const got = out.split(/\r?\n/).filter(Boolean);
        const want = homes.flatMap((h) => [taskName(h, DEFAULT_HOME), guardianTaskName(h, DEFAULT_HOME)]);
        expect(got).toEqual(want);
        expect(want.slice(0, 4)).toEqual(['Pocket Agent', 'Pocket Agent Guardian', 'Pocket Agent', 'Pocket Agent Guardian']);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 150_000);
  }
});
