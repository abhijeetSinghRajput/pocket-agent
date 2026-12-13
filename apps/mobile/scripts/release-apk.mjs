#!/usr/bin/env node
// Publishes the APK built by `npm run apk` so the app can update itself: uploads it as
// `pocket-agent.apk` with `latest.json` (version, size, MD5) to the `mobile-preview` release. The
// app compares the version, downloads the APK, checks size and MD5, then Android checks the
// signature and asks before installing. It also records the APK's native fingerprint and commit,
// which over-the-air updates for this version are checked against (scripts/ota-preflight.mjs).
//
//   npm run release:apk -- "What's new, one line per change"
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { releaseSource } from './release-env.mjs';

const root = path.resolve(import.meta.dirname, '..');
const REPO = 'abhijeetSinghRajput/pocket-agent';
const TAG = 'mobile-preview';
const config = readFileSync(path.join(root, 'app.config.ts'), 'utf8');
const versionName = /version: '([^']+)'/.exec(config)?.[1];
const versionCode = Number(/versionCode: (\d+)/.exec(config)?.[1]);
if (!versionName || !versionCode) throw new Error('No version / versionCode in app.config.ts');

// Only the APK built from the commit checked out now (by `npm run apk`, which records it).
const { commit } = releaseSource();
const record = path.join(root, 'dist', `native-fingerprint-${versionName}.json`);
const { commit: builtFrom, fingerprint } = JSON.parse(readFileSync(record, 'utf8'));
if (builtFrom !== commit)
  throw new Error(
    `dist/pocket-agent-${versionName}.apk was built from ${builtFrom ?? 'an unrecorded commit'}, not ${commit}: run \`npm run apk\` again.`,
  );

const built = path.join(root, 'dist', `pocket-agent-${versionName}.apk`);
const data = readFileSync(built);
const tmp = os.tmpdir();
const apk = path.join(tmp, 'pocket-agent.apk');
copyFileSync(built, apk);
const latest = {
  versionName,
  versionCode,
  url: `https://github.com/${REPO}/releases/download/${TAG}/pocket-agent.apk`,
  size: statSync(built).size,
  md5: createHash('md5').update(data).digest('hex'),
  sha256: createHash('sha256').update(data).digest('hex'),
  notes: process.argv.slice(2).join(' ').trim() || undefined,
  // For over-the-air updates (scripts/ota.mjs), on any PC: the native parts this APK was built with,
  // and the commit it was built from. The app and the website ignore these.
  fingerprint,
  commit,
};
const json = path.join(tmp, 'latest.json');
writeFileSync(json, JSON.stringify(latest, null, 2));
// The APK first: an app that reads the new latest.json before the new APK is there would find a
// mismatch and install nothing (it never installs a file that doesn't match).
execFileSync('gh', ['release', 'upload', TAG, apk, '--clobber', '--repo', REPO], { stdio: 'inherit' });
execFileSync('gh', ['release', 'upload', TAG, json, '--clobber', '--repo', REPO], { stdio: 'inherit' });
console.log(`Published ${versionName} (${versionCode}), ${latest.size} bytes, md5 ${latest.md5}`);
