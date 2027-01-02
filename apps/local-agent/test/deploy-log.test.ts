import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// deploy-live.ps1 / recover-live.ps1 write their log while others read it (the Guardian's
// diagnostics, a rehearsal, a person watching). Their old Add-Content dropped lines on a sharing
// conflict without stopping the script (1 Jan 2027: deploys that worked, logs without "ONLINE").
// This runs each script's own Log function against a reader polling every 5 ms: no line may be lost.

// (PA_SCRIPTS_DIR: to show the test fails on an older copy of the scripts.)
const SCRIPTS = process.env['PA_SCRIPTS_DIR'] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const N = 300;

/** The script's `function Log(...) { ... }` block, as written in the file. */
function logFunction(script: string): string {
  const text = readFileSync(path.join(SCRIPTS, script), 'utf8').replace(/\r\n/g, '\n');
  const start = text.indexOf('\nfunction Log(');
  expect(start, `${script}: function Log`).toBeGreaterThan(0);
  const end = text.indexOf('\n}\n', start);
  return text.slice(start + 1, end + 2);
}

const run = (file: string, args: string[]) =>
  new Promise<string>((resolve, reject) =>
    execFile(file, args, { windowsHide: true, timeout: 120_000 }, (e, out, err) =>
      e ? reject(new Error(`${e.message}\n${err}`)) : resolve(out),
    ),
  );

describe.skipIf(process.platform !== 'win32')('deploy scripts: Log under concurrent readers', () => {
  for (const script of ['deploy-live.ps1', 'recover-live.ps1']) {
    it(`${script}: every line is written while the log is read every 5 ms`, async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'pa-deploy-log-'));
      try {
        const log = path.join(dir, 'deploy.log');
        const ps1 = path.join(dir, 'write.ps1');
        writeFileSync(
          ps1,
          `$ErrorActionPreference = 'Continue'\n$log = '${log.replace(/'/g, "''")}'\n${logFunction(script)}\n` +
            `for ($i = 0; $i -lt ${N}; $i++) { Log "line $i" }\n`,
        );
        let reads = 0;
        const reader = setInterval(() => {
          try {
            readFileSync(log, 'utf8');
            reads++;
          } catch {
            /* a busy moment: the writer is what is under test */
          }
        }, 5);
        try {
          await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1]);
        } finally {
          clearInterval(reader);
        }
        const lines = readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean);
        expect(reads).toBeGreaterThan(0);
        expect(lines).toHaveLength(N);
        lines.forEach((l, i) => expect(l).toMatch(new RegExp(`^\\d{4}-\\d\\d-\\d\\dT\\S+ (recover: )?line ${i}$`)));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 150_000);
  }
});
