import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  forOlderRuntime,
  packageKnowsKeepChatsState,
  pauseStarts,
  readDesiredState,
  resumeStarts,
} from '../desired-state.js';
import { InstanceLock, queryLock } from '../instance-lock.js';
import { packageFingerprint, packageVersion } from './fingerprint.js';
import { guardianRecoveryFile, packagePaths } from './paths.js';

/**
 * Putting the last known good install back, as a journal of steps. Every step first checks the
 * files on disk, so it can run again after a crash at any point (of the Guardian, or the PC) and
 * still end in one of two states: the known good version installed, or nothing changed.
 * Chats in session hosts are not touched (the supervisor's next agent picks them up), nor is any
 * state file: credentials, chats, queued messages and approvals stay as they are. (One exception:
 * a "stop" that keeps chats is rewritten in the form an older runtime reads, see desired-state.ts.)
 */
export interface RollbackJournal {
  op: 'rollback';
  step: 'start' | 'paused' | 'moved' | 'restored' | 'verified';
  from: string | null;
  to: { dir: string; version: string; fingerprint: string };
  /** Where the broken install was moved. */
  broken: string;
  startedAt: string;
}

export interface RollbackDeps {
  home: string;
  prefix: string;
  nodePath: string;
  log: (msg: string) => void;
  now?: () => number;
  /** How long to wait for a starting agent to let go (tests shorten it). */
  waitMs?: number;
}

export type RollbackResult =
  { ok: true; version: string; from: string | null } | { ok: false; reason: string; restored: boolean };

export function readRecovery(home: string): RollbackJournal | null {
  try {
    const j = JSON.parse(readFileSync(guardianRecoveryFile(home), 'utf8')) as RollbackJournal;
    return j.op === 'rollback' ? j : null;
  } catch {
    return null;
  }
}

function save(home: string, j: RollbackJournal): void {
  const file = guardianRecoveryFile(home);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(j, null, 2));
  renameSync(`${file}.tmp`, file);
}

export function versionRuns(
  nodePath: string,
  cliPath: string,
  expect: string,
  timeoutMs = 20_000,
): Promise<boolean> {
  if (!existsSync(cliPath)) return Promise.resolve(false);
  return new Promise((resolve) =>
    execFile(nodePath, [cliPath, '--version'], { windowsHide: true, timeout: timeoutMs }, (e, out) =>
      resolve(!e && String(out).trim() === expect),
    ),
  );
}

export function startRollback(
  deps: RollbackDeps,
  from: string | null,
  to: RollbackJournal['to'],
): RollbackJournal {
  const now = deps.now?.() ?? Date.now();
  const j: RollbackJournal = {
    op: 'rollback',
    step: 'start',
    from,
    to,
    broken: `${packagePaths(deps.prefix).pkgDir}.broken-${now}`,
    startedAt: new Date(now).toISOString(),
  };
  save(deps.home, j);
  return j;
}

/** Runs (or resumes) a rollback to its end. */
export async function runRollback(deps: RollbackDeps, j: RollbackJournal): Promise<RollbackResult> {
  // One change to the install at a time (see safeUpdate): an update running now wins.
  const got = await InstanceLock.acquire(deps.home, 'update', 'guardian');
  if (!('lock' in got)) {
    if (j.step === 'start') rmSync(guardianRecoveryFile(deps.home), { force: true });
    return { ok: false, reason: 'an update is changing the install; left to it', restored: false };
  }
  try {
    return await runRollbackLocked(deps, j);
  } finally {
    got.lock.release();
  }
}

async function runRollbackLocked(deps: RollbackDeps, j: RollbackJournal): Promise<RollbackResult> {
  const { pkgDir, cliPath } = packagePaths(deps.prefix);
  const done = (r: RollbackResult) => {
    rmSync(guardianRecoveryFile(deps.home), { force: true });
    return r;
  };
  const step = (s: RollbackJournal['step']) => {
    j.step = s;
    save(deps.home, j);
  };
  // A "stop" that keeps chats, as the version put back reads it (an older one would take this
  // version's form for running and start the agent: see desired-state.ts).
  const keepStopForTarget = () => {
    if (packageKnowsKeepChatsState(existsSync(j.to.dir) ? j.to.dir : pkgDir)) return;
    if (forOlderRuntime(deps.home)) deps.log(`the stop (chats kept) is recorded as ${j.to.version} reads it`);
  };
  try {
    if (j.step === 'start') {
      // Nothing starts the agent while its files change (the supervisor honours the pause).
      pauseStarts(deps.home, 10 * 60_000);
      step('paused');
    }
    if (j.step === 'paused') {
      // A starting agent gets a moment to fail; one that runs fine now means: nothing to fix.
      const deadline = (deps.now?.() ?? Date.now()) + (deps.waitMs ?? 45_000);
      for (;;) {
        const lock = await queryLock(deps.home, 'agent');
        if (lock.state === 'free') break;
        if (lock.state === 'held' && Date.now() - lock.info.since > 60_000) {
          resumeStarts(deps.home);
          return done({
            ok: false,
            reason: 'the agent started fine meanwhile; nothing changed',
            restored: false,
          });
        }
        if (Date.now() > deadline) {
          resumeStarts(deps.home);
          return done({ ok: false, reason: 'the agent did not stop; nothing changed', restored: false });
        }
        await new Promise((r) => setTimeout(r, 1_000));
      }
      if (!existsSync(j.to.dir) && packageFingerprint(pkgDir) !== j.to.fingerprint) {
        resumeStarts(deps.home);
        return done({
          ok: false,
          reason: 'the known good install is gone; nothing changed',
          restored: false,
        });
      }
      keepStopForTarget();
      if (existsSync(pkgDir) && packageFingerprint(pkgDir) !== j.to.fingerprint) renameSync(pkgDir, j.broken);
      step('moved');
    }
    if (j.step === 'moved') {
      keepStopForTarget();
      if (!existsSync(pkgDir)) renameSync(j.to.dir, pkgDir);
      step('restored');
    }
    if (j.step === 'restored') {
      const ok =
        packageFingerprint(pkgDir) === j.to.fingerprint &&
        packageVersion(pkgDir) === j.to.version &&
        (await versionRuns(deps.nodePath, cliPath, j.to.version));
      if (!ok) {
        // The known good install doesn't run here either: put the other one back as it was.
        if (existsSync(j.broken)) {
          if (existsSync(pkgDir)) renameSync(pkgDir, j.to.dir);
          renameSync(j.broken, pkgDir);
        }
        resumeStarts(deps.home);
        return done({
          ok: false,
          reason: 'the known good version did not run; the installed one was put back',
          restored: false,
        });
      }
      step('verified');
    }
    if (j.step === 'verified') {
      if (readDesiredState(deps.home).pauseUntil) resumeStarts(deps.home);
      deps.log(`rolled back from ${j.from ?? 'a broken install'} to ${j.to.version}`);
      return done({ ok: true, version: j.to.version, from: j.from });
    }
    return done({ ok: false, reason: `unknown step ${j.step as string}`, restored: false });
  } catch (e) {
    // Left in the journal: the next tick (or the next Guardian) carries on from this step.
    deps.log(`rollback step ${j.step} failed: ${(e as Error).message}`);
    return { ok: false, reason: (e as Error).message, restored: false };
  }
}
