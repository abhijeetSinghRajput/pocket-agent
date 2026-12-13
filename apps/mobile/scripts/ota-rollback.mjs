#!/usr/bin/env node
// Sends every phone on this app version back to the code inside its APK: publishes a signed
// "roll back to embedded" directive in place of the version's update manifest. Use it when an
// update is bad but doesn't crash at once (a crash at start is rolled back on the phone itself).
// Publishing a fixed update afterwards (`npm run ota`) moves the phones on again.
//
//   npm run ota:rollback                           (the version in app.config.ts)
//   npm run ota:rollback -- 2.8.2
//   npm run ota:rollback -- --installed=2.8.2      (also check the version the phone's Profile shows)
//   npm run ota:rollback -- --yes=rollback-2.8.2   (no terminal: the confirmation)
//
// Checks first (scripts/ota-preflight.mjs, the same as an update's where they apply): the version
// config, a checkout not behind origin/main, a commit that is on origin, and a target version that
// is the one phones install. No fingerprint check: a rollback ships no code, native or not. Nothing
// may be forced. Then a summary, and nothing is published until `rollback-<version>` is typed back.
import { createSign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import {
  confirm,
  gitState,
  parseArgs,
  readReleaseJson,
  refusal,
  releaseConfig,
  rollbackPhrase,
  rollbackPreflight,
  rollbackSummary,
} from './ota-preflight.mjs';

const root = path.resolve(import.meta.dirname, '..');
const REPO = 'abhijeetSinghRajput/pocket-agent';
const MANIFESTS = 'ota-updates';
const key = path.join(root, 'keys', 'private-key.pem');
if (!existsSync(key))
  throw new Error('No signing key at keys/private-key.pem: a rollback must be signed too.');
// gh is a plain program: no shell (a shell would split text with spaces and quotes).
const gh = (args) =>
  execFileSync('gh', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const git = (args) =>
  execFileSync('git', args, {
    cwd: path.resolve(root, '..', '..'),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

// ── Preflight: every check runs, then every failure is listed at once.
const opts = parseArgs(process.argv.slice(2));
const pkgVersion = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const config = releaseConfig(readFileSync(path.join(root, 'app.config.ts'), 'utf8'), pkgVersion);
const state = gitState(git);
const latestApk = readReleaseJson(gh, REPO, 'mobile-preview', 'latest.json');
const { target, blocking } = rollbackPreflight({
  words: opts.words,
  config,
  state,
  latestApk,
  installed: opts.installed,
  force: opts.force,
});
if (blocking.length) throw new Error(refusal(blocking, 'Rollback'));

// What the rollback replaces (read only): what is published for this version now.
const previous = readReleaseJson(gh, REPO, MANIFESTS, `manifest-${target}.json`);
let previousBody = null;
try {
  previousBody = previous?.body ? JSON.parse(previous.body) : null;
} catch {
  /* unreadable: shown as "an update" */
}
console.log(
  rollbackSummary({
    target,
    apkCommit: latestApk?.versionName === target ? latestApk.commit : undefined,
    channel: MANIFESTS,
    installedApk: latestApk?.versionName,
    replaces: previous
      ? previous.kind === 'directive'
        ? 'a rollback directive (already rolled back)'
        : `${previousBody?.metadata?.message ?? 'an update'} (${previousBody?.createdAt ?? 'unknown date'})`
      : null,
    branch: state.branch,
    commit: state.commit,
    remoteRefs: state.remoteRefs,
  }),
);
const rl = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : null;
try {
  await confirm({
    version: target,
    yes: opts.yes,
    interactive: !!rl,
    ask: (q) => rl.question(q),
    phrase: rollbackPhrase(target),
    action: 'publish this rollback',
  });
} finally {
  rl?.close();
}

const body = JSON.stringify({
  type: 'rollBackToEmbedded',
  parameters: { commitTime: new Date().toISOString() },
});
const signature = createSign('RSA-SHA256').update(body, 'utf8').sign(readFileSync(key, 'utf8'), 'base64');
const file = path.join(os.tmpdir(), `manifest-${target}.json`);
writeFileSync(file, JSON.stringify({ kind: 'directive', body, signature }));
execFileSync('gh', ['release', 'upload', MANIFESTS, file, '--clobber', '--repo', REPO], {
  stdio: 'inherit',
});
console.log(`Phones on ${target} go back to the code inside their APK at their next start.`);
