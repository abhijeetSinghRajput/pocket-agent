import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pauseStarts, readDesiredState } from '../src/desired-state.js';
import { packageFingerprint, packageVersion } from '../src/guardian/fingerprint.js';
import { guardianRecoveryFile, packagePaths } from '../src/guardian/paths.js';
import { readRecovery, runRollback, startRollback, type RollbackJournal } from '../src/guardian/rollback.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A fake install: package.json + dist/cli.js that prints its version (or crashes). */
function pkg(dir: string, version: string, works = true) {
  mkdirSync(path.join(dir, 'dist'), { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@mrcodium/pocket-agent', version }));
  writeFileSync(
    path.join(dir, 'dist', 'cli.js'),
    works ? `console.log(${JSON.stringify(version)});` : `process.exit(3);`,
  );
}

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pa-guardian-rb-'));
  dirs.push(root);
  const home = path.join(root, 'home');
  const prefix = path.join(root, 'npm');
  mkdirSync(home, { recursive: true });
  const p = packagePaths(prefix);
  pkg(p.pkgDir, '3.16.3', false); // the new version: crashes
  pkg(p.previous, '3.16.2'); // the known good one
  // Something that must never be touched.
  writeFileSync(path.join(home, 'config.json'), '{"deviceId":"x"}');
  writeFileSync(path.join(home, 'credentials.dpapi'), 'SECRET');
  const to = { dir: p.previous, version: '3.16.2', fingerprint: packageFingerprint(p.previous)! };
  const deps = { home, prefix, nodePath: process.execPath, log: () => undefined, waitMs: 2_000 };
  return { root, home, prefix, p, to, deps };
}

const untouched = (home: string) =>
  readFileSync(path.join(home, 'config.json'), 'utf8') === '{"deviceId":"x"}' &&
  readFileSync(path.join(home, 'credentials.dpapi'), 'utf8') === 'SECRET';

describe('rollback to the last known good install', () => {
  it('puts it back, keeps the broken one aside, lifts the pause, touches no state file', async () => {
    const t = setup();
    const r = await runRollback(t.deps, startRollback(t.deps, '3.16.3', t.to));
    expect(r).toMatchObject({ ok: true, version: '3.16.2', from: '3.16.3' });
    expect(packageVersion(t.p.pkgDir)).toBe('3.16.2');
    expect(packageFingerprint(t.p.pkgDir)).toBe(t.to.fingerprint);
    expect(existsSync(readRecovery(t.home)?.broken ?? '')).toBe(false); // journal gone
    expect(readDesiredState(t.home).pauseUntil).toBeUndefined();
    expect(untouched(t.home)).toBe(true);
  });

  for (const crashedAt of ['paused', 'moved', 'restored'] as const)
    it(`a Guardian that died after step "${crashedAt}" is finished by the next one`, async () => {
      const t = setup();
      const j: RollbackJournal = startRollback(t.deps, '3.16.3', t.to);
      // Recreate exactly what the disk looks like after that step.
      pauseStarts(t.home, 10 * 60_000);
      if (crashedAt === 'moved' || crashedAt === 'restored') renameSync(t.p.pkgDir, j.broken);
      if (crashedAt === 'restored') renameSync(t.p.previous, t.p.pkgDir);
      j.step = crashedAt;
      writeFileSync(guardianRecoveryFile(t.home), JSON.stringify(j));
      const r = await runRollback(t.deps, readRecovery(t.home)!);
      expect(r).toMatchObject({ ok: true, version: '3.16.2' });
      expect(packageVersion(t.p.pkgDir)).toBe('3.16.2');
      expect(existsSync(j.broken)).toBe(true);
      expect(existsSync(guardianRecoveryFile(t.home))).toBe(false);
      expect(readDesiredState(t.home).pauseUntil).toBeUndefined();
      expect(untouched(t.home)).toBe(true);
    });

  it('if the known good version does not run either, the installed one is put back as it was', async () => {
    const t = setup();
    writeFileSync(path.join(t.p.previous, 'dist', 'cli.js'), 'process.exit(5);'); // breaks after it was verified
    const to = { ...t.to, fingerprint: packageFingerprint(t.p.previous)! };
    const r = await runRollback(t.deps, startRollback(t.deps, '3.16.3', to));
    expect(r.ok).toBe(false);
    expect(packageVersion(t.p.pkgDir)).toBe('3.16.3');
    expect(packageVersion(t.p.previous)).toBe('3.16.2');
    expect(readDesiredState(t.home).pauseUntil).toBeUndefined();
  });

  it('a known good install that disappeared: nothing is changed', async () => {
    const t = setup();
    rmSync(t.p.previous, { recursive: true });
    const r = await runRollback(t.deps, startRollback(t.deps, '3.16.3', t.to));
    expect(r).toMatchObject({ ok: false });
    expect(packageVersion(t.p.pkgDir)).toBe('3.16.3');
  });
});

describe('a rollback never runs while an update changes the install', () => {
  it('refuses, changes nothing, and leaves the update to finish', async () => {
    const { InstanceLock } = await import('../src/instance-lock.js');
    const t = setup();
    const held = await InstanceLock.acquire(t.home, 'update', 'test-update');
    if (!('lock' in held)) throw new Error('could not take the lock');
    try {
      const r = await runRollback(t.deps, startRollback(t.deps, '3.16.3', t.to));
      expect(r).toMatchObject({ ok: false });
      expect(packageVersion(t.p.pkgDir)).toBe('3.16.3');
      expect(packageVersion(t.p.previous)).toBe('3.16.2');
      expect(existsSync(guardianRecoveryFile(t.home))).toBe(false);
    } finally {
      held.lock.release();
    }
  });
});
