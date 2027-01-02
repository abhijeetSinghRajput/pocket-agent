// guardianKeptOnRollback (the deploy rehearsal's expectation) must be exactly the rule that
// deploy-live.ps1 and recover-live.ps1 apply (DisableGuardianIfOld). The scripts' own two lines are
// run in PowerShell here for every version, so the test and the scripts can't drift apart.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { guardianKeptOnRollback } from './e2e/rollback-rule.js';

const VERSIONS = [
  '3.15.9', // npm latest: a real upgrade path (pre-supervision)
  '3.16.0',
  '3.16.9',
  '3.17.0',
  '3.17.1-p0test',
  '3.18.2', // production
  '3.18.4-beta.go.2',
  '3.18.5-p0test', // the rehearsal's synthetic newer build
  '4.0.0',
  '2.99.99',
];

/** The rule lines of a script's DisableGuardianIfOld, evaluated for each version: 'keep' or 'off'. */
function scriptRule(script: string): Record<string, string> {
  const text = readFileSync(path.join(import.meta.dirname, '..', 'scripts', script), 'utf8');
  const fn = text.slice(text.indexOf('function DisableGuardianIfOld'));
  const parse = fn.split('\n').find((l) => l.includes('$p = @('))!.trim();
  const rule = fn.split('\n').find((l) => l.trim().startsWith('if ($p[0]'))!.trim();
  expect(rule).toMatch(/\{ return \}$/);
  const body = VERSIONS.map(
    (v) => `$ver = '${v}'; ${parse}; ${rule.replace('{ return }', `{ '${v}=keep' } else { '${v}=off' }`)}`,
  ).join('\n');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', body], { encoding: 'utf8' });
  return Object.fromEntries(
    out
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => l.trim().split('=') as [string, string]),
  );
}

describe.skipIf(process.platform !== 'win32')("the rehearsal's rollback rule is the deploy scripts' rule", () => {
  for (const script of ['deploy-live.ps1', 'recover-live.ps1'])
    it(`${script}: the same answer for every version`, () => {
      const ps = scriptRule(script);
      for (const v of VERSIONS) expect([v, ps[v]]).toEqual([v, guardianKeptOnRollback(v) ? 'keep' : 'off']);
    });

  it('the versions the rehearsals use: 3.15.9 turns it off, 3.18.2 keeps it', () => {
    expect(guardianKeptOnRollback('3.15.9')).toBe(false);
    expect(guardianKeptOnRollback('3.16.9')).toBe(false);
    expect(guardianKeptOnRollback('3.17.0')).toBe(true);
    expect(guardianKeptOnRollback('3.18.2')).toBe(true);
  });
});
