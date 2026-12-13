// The environment every release is made with: the APK build and the over-the-air updates must use
// the same one (the API address is built into both).
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const releaseEnv = () => ({
  ...process.env,
  EXPO_PUBLIC_API_URL: process.env.EXPO_PUBLIC_API_URL || 'https://pocket-agent-api.onrender.com',
  EXPO_PUBLIC_PROJECTED_CHAT_HISTORY: process.env.EXPO_PUBLIC_PROJECTED_CHAT_HISTORY ?? 'true',
  GOOGLE_SERVICES_JSON: './google-services.json',
});

/**
 * A fingerprint of the app's native parts (modules, plugins, permissions, native config). Recorded
 * with each APK; an over-the-air update is refused when it differs (the update would need a new APK).
 */
export function nativeFingerprint() {
  const root = path.resolve(import.meta.dirname, '..');
  const out = execFileSync('npx', ['expo-updates', 'fingerprint:generate', '--platform', 'android'], {
    cwd: root,
    env: releaseEnv(),
    encoding: 'utf8',
    shell: process.platform === 'win32',
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out).hash;
}

const mobile = path.resolve(import.meta.dirname, '..');
const repo = path.resolve(mobile, '..', '..');
/** What goes into the app: the app itself and the shared packages Metro bundles from source. */
const APP_PATHS = ['apps/mobile', 'packages/core', 'packages/protocol'];

/**
 * A release (APK or update) is made only from committed code, so it can always be rebuilt exactly:
 * refuses when anything that goes into the app is changed or new and not committed. Returns the
 * commit and the lockfile's hash, recorded with the APK. `at`: the repository (tests use a scratch one).
 */
export function releaseSource(at = repo) {
  const git = (args) => execFileSync('git', args, { cwd: at, encoding: 'utf8' }).trim();
  const dirty = git(['status', '--porcelain', '--untracked-files=all', '--', ...APP_PATHS]);
  if (dirty)
    throw new Error(`A release is made only from committed code. Commit or remove these first:\n${dirty}`);
  return {
    commit: git(['rev-parse', 'HEAD']),
    lockfile: createHash('sha256')
      .update(readFileSync(path.join(at, 'apps', 'mobile', 'package-lock.json')))
      .digest('hex'),
  };
}

/**
 * node_modules must be exactly what `npm ci` installs from package-lock.json (not a pnpm or
 * `npm install` tree with other versions): npm records what it installed in
 * node_modules/.package-lock.json, and every package of the lockfile must be there at its version.
 */
export function assertInstalledFromLockfile() {
  const read = (file) => JSON.parse(readFileSync(file, 'utf8')).packages ?? {};
  const hidden = path.join(mobile, 'node_modules', '.package-lock.json');
  if (!existsSync(hidden))
    throw new Error('node_modules was not installed by npm: run `npm ci` in apps/mobile.');
  const locked = read(path.join(mobile, 'package-lock.json'));
  const installed = read(hidden);
  const wrong = Object.entries(locked).filter(
    ([name, p]) => name && !p.optional && !p.link && installed[name]?.version !== p.version,
  );
  if (wrong.length)
    throw new Error(
      `node_modules differs from package-lock.json (${wrong.length} packages, e.g. ${wrong[0][0]}): run \`npm ci\` in apps/mobile.`,
    );
}
