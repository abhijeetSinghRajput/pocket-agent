// What an over-the-air update must pass before it is published (scripts/ota.mjs). Pure checks:
// everything they read (git, the APK release, the native fingerprint) comes in as arguments, so
// scripts/test/ota-preflight.test.mjs can run them against fakes and throwaway git repos.
//
// The checks, and the one `--force` may skip:
//   dirty        refused  anything going into the app is changed or new and not committed
//   lockfile     refused  node_modules is not exactly what `npm ci` installs from package-lock.json
//   config       refused  app.config.ts and package.json disagree on the version, or the runtime
//                         version is not the app version (manifest-<version>.json would reach no one)
//   offline      refused  origin can't be fetched, so nothing below can be checked
//   stale        refused  origin/main has commits this checkout doesn't (an update from an old
//                         checkout replaces newer code on the phones)
//   unpushed     refused  the commit is on no remote branch and no pushed tag (it could not be rebuilt)
//   version      refused  the version doesn't match the APK phones install (mobile-preview/latest.json),
//                         or the version given with --installed (what the phone's Profile shows)
//   fingerprint  refused  the native parts differ from the APK's recorded fingerprint (the update
//                         could crash the app: it needs a new APK)
//   fingerprint-unrecorded
//                FORCEABLE no fingerprint is recorded for this version, on this PC (dist/) or with
//                         the published APK: `--force` = "I checked the change since the APK is code
//                         only". Never skips a fingerprint that is recorded and differs.
//
// A rollback (scripts/ota-rollback.mjs) publishes no code: a signed directive sends the phones of one
// version back to the code inside their APK. It runs config, offline, stale, unpushed and version
// (the version it targets must be the one phones install), skips dirty/lockfile/fingerprint because
// nothing is bundled or shipped, and has nothing --force may skip: --force is refused.

/** The only checks `--force` may skip, and what forcing them means. */
export const FORCEABLE = Object.freeze({
  'fingerprint-unrecorded':
    'No native fingerprint is recorded for this version (not built on this PC, not published with the APK): ' +
    'run again with --force only after checking that nothing native changed since the APK.',
});

const problem = (id, message) => ({ id, message, forceable: id in FORCEABLE });

/** `--force`, `--yes=<version>`, `--installed=<version>`; the rest is the update's message. */
export function parseArgs(argv) {
  const opts = { force: false, yes: undefined, installed: undefined };
  const words = [];
  for (const a of argv) {
    if (a === '--force') opts.force = true;
    else if (a.startsWith('--yes=')) opts.yes = a.slice(6);
    else if (a.startsWith('--installed=')) opts.installed = a.slice(12);
    else if (a.startsWith('--'))
      throw new Error(`Unknown option ${a} (known: --force, --yes=<version>, --installed=<version>)`);
    else words.push(a);
  }
  return { ...opts, words, message: words.join(' ').trim() || 'Update' };
}

/** A release file's JSON (latest.json, manifest-<v>.json), or null. `gh(args)` returns stdout. */
export function readReleaseJson(gh, repo, tag, file) {
  try {
    return JSON.parse(gh(['release', 'download', tag, '--repo', repo, '--pattern', file, '--output', '-']));
  } catch {
    return null;
  }
}

/** The version and runtime version from app.config.ts, checked against package.json. */
export function releaseConfig(configText, packageVersion) {
  const problems = [];
  const version = /version: '([^']+)'/.exec(configText)?.[1] ?? null;
  const policy = /runtimeVersion:\s*\{\s*policy:\s*'([^']+)'/.exec(configText)?.[1] ?? null;
  if (!version) problems.push(problem('config', 'No version in app.config.ts.'));
  else if (packageVersion !== version)
    problems.push(
      problem(
        'config',
        `app.config.ts says ${version} but package.json says ${packageVersion}: bump both together.`,
      ),
    );
  if (policy !== 'appVersion')
    problems.push(
      problem(
        'config',
        `runtimeVersion policy is ${policy ?? 'missing'}, not appVersion: updates are published as manifest-<app version>.json, which phones would not ask for.`,
      ),
    );
  return { version, runtimeVersion: policy === 'appVersion' ? version : null, problems };
}

/**
 * Where the commit stands against origin. `git(args)` returns stdout (trimmed) and throws on a
 * non-zero exit. Fetches origin first: an old remote-tracking branch would hide a stale checkout.
 */
export function gitState(git, { remote = 'origin', main = 'main' } = {}) {
  const problems = [];
  const commit = git(['rev-parse', 'HEAD']);
  const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
  try {
    // --prune: a branch deleted on the remote must not still count as "pushed" below. No --tags (with
    // --prune it would delete local-only tags); tags are checked against the remote with ls-remote.
    git(['fetch', '--quiet', '--prune', remote]);
  } catch (e) {
    problems.push(
      problem('offline', `Can't fetch ${remote} to check this checkout is current: ${firstLine(e)}`),
    );
    return { commit, branch, behind: null, remoteRefs: [], problems };
  }
  const upstream = `${remote}/${main}`;
  const behind = Number(git(['rev-list', '--count', `HEAD..${upstream}`]));
  if (behind > 0)
    problems.push(
      problem(
        'stale',
        `This checkout is ${behind} commit(s) behind ${upstream}: an update from it would replace newer code on the phones. ` +
          `Pull or rebase onto ${upstream} first.`,
      ),
    );
  const branches = lines(git(['branch', '-r', '--contains', 'HEAD'])).filter(
    (b) => b.startsWith(`${remote}/`) && !b.includes('->'),
  );
  const tags = lines(git(['tag', '--points-at', 'HEAD'])).filter((t) => {
    try {
      return git(['ls-remote', '--tags', remote, `refs/tags/${t}`]) !== '';
    } catch {
      return false;
    }
  });
  const remoteRefs = [...branches, ...tags.map((t) => `tag ${t}`)];
  if (!remoteRefs.length)
    problems.push(
      problem(
        'unpushed',
        `Commit ${commit.slice(0, 12)} is on no ${remote} branch and no pushed tag: push it (or a tag on it) so this update can be rebuilt.`,
      ),
    );
  return { commit, branch, behind, remoteRefs, problems };
}

/** The version this update is for, against the APK phones install and what the phone says. */
export function versionCheck({ version, latestApk, installed, what = 'update' }) {
  const subject = what === 'rollback' ? `this rollback targets ${version}` : `this checkout is ${version}`;
  const problems = [];
  if (!latestApk)
    problems.push(problem('version', "Can't read the published APK's version (mobile-preview/latest.json)."));
  else if (latestApk.versionName !== version)
    problems.push(
      problem(
        'version',
        `Phones install ${latestApk.versionName} (mobile-preview/latest.json) but ${subject}: ` +
          `it reaches none of them. Target ${latestApk.versionName}, or release the ${version} APK first.`,
      ),
    );
  if (installed !== undefined && installed !== version)
    problems.push(
      problem('version', `The phone runs ${installed} (--installed) but this ${what} is for ${version}.`),
    );
  return problems;
}

/**
 * The native parts now against the APK's: `local` is dist/native-fingerprint-<version>.json (or
 * null), `published` the fingerprint published with the APK for this version (or null).
 */
export function fingerprintCheck({ version, current, local, published }) {
  const problems = [];
  const recorded = local?.fingerprint ?? published ?? null;
  if (local?.fingerprint && published && local.fingerprint !== published)
    problems.push(
      problem(
        'fingerprint',
        `The ${version} APK built on this PC and the published one have different native fingerprints.`,
      ),
    );
  if (!recorded) problems.push(problem('fingerprint-unrecorded', FORCEABLE['fingerprint-unrecorded']));
  else if (recorded !== current)
    problems.push(
      problem(
        'fingerprint',
        `Native parts changed since the ${version} APK (${short(recorded)} → ${short(current)}): this needs a new APK ` +
          '(bump the version), not an update. --force does not skip this.',
      ),
    );
  return { recorded, problems };
}

/** Runs a check that throws (releaseSource, assertInstalledFromLockfile) as one more problem. */
export function guard(id, check) {
  try {
    return { value: check(), problems: [] };
  } catch (e) {
    return { value: null, problems: [problem(id, String(e?.message ?? e))] };
  }
}

/** Which problems stop the release: all of them, except the forceable ones when forced. */
export function decide(problems, force) {
  const bypassed = force ? problems.filter((p) => p.forceable) : [];
  const blocking = problems.filter((p) => !(force && p.forceable));
  return { blocking, bypassed };
}

export function refusal(blocking, what = 'Update') {
  return (
    `${what} not published: ${blocking.length} check(s) failed.\n` +
    blocking
      .map((p) => `  [${p.id}] ${p.message}${p.forceable ? ' (--force may skip this one)' : ''}`)
      .join('\n')
  );
}

/** What is about to be published, before anyone confirms it. */
export function summary(s) {
  const rows = [
    ['Branch', s.branch],
    ['Commit', `${s.commit}${s.remoteRefs?.length ? ` (on ${s.remoteRefs.join(', ')})` : ''}`],
    ['App version', s.version],
    ['Runtime version', `${s.runtimeVersion} (policy appVersion)`],
    ['Channel', `release ${s.channel}, manifest-${s.runtimeVersion}.json`],
    ['Phones install', s.installedApk ?? 'unknown'],
    [
      'Native fingerprint',
      `${s.fingerprint}${s.recorded ? (s.recorded === s.fingerprint ? ' (matches the APK)' : ` (APK: ${s.recorded})`) : ' (no APK record)'}`,
    ],
    ['Replaces', s.replaces ?? 'nothing found (no manifest for this version, or it could not be read)'],
    ['Message', s.message],
  ];
  if (s.bypassed?.length) rows.push(['FORCED', s.bypassed.map((p) => p.id).join(', ')]);
  const w = Math.max(...rows.map(([k]) => k.length));
  return ['Over-the-air update:', ...rows.map(([k, v]) => `  ${k.padEnd(w)}  ${v}`)].join('\n');
}

/**
 * Publishing needs an explicit yes: typing the version at the prompt, or `--yes=<version>` when
 * there is no terminal. `ask(question)` returns the typed answer.
 */
export async function confirm({
  version,
  yes,
  interactive,
  ask,
  phrase = version,
  action = 'publish this update',
}) {
  if (yes !== undefined) {
    if (yes !== phrase) throw new Error(`--yes=${yes} doesn't match: it must be ${phrase} (for ${version}).`);
    return;
  }
  if (!interactive) throw new Error(`No terminal to confirm in: pass --yes=${phrase} to ${action}.`);
  const answer = (await ask(`Type ${phrase} to ${action} (anything else cancels): `)).trim();
  if (answer !== phrase) throw new Error('Cancelled: nothing was published.');
}

// ── Rollback

/** What a rollback must type back (or pass as --yes=): never the same as an update's. */
export const rollbackPhrase = (version) => `rollback-${version}`;

/**
 * A rollback's checks. `words` are the command's words (at most a version; app.config.ts's when
 * none); config, state and latestApk come from releaseConfig, gitState and latest.json.
 */
export function rollbackPreflight({ words, config, state, latestApk, installed, force }) {
  const problems = [...config.problems, ...state.problems];
  if (words.length > 1)
    problems.push(problem('usage', `A rollback takes at most a version, not "${words.join(' ')}".`));
  const target = words[0] ?? config.version;
  if (!target) problems.push(problem('usage', 'Which version? None given and none in app.config.ts.'));
  else problems.push(...versionCheck({ version: target, latestApk, installed, what: 'rollback' }));
  if (force)
    problems.push(
      problem(
        'force',
        'A rollback has no check --force may skip: run it without --force once the checks pass.',
      ),
    );
  return { target, ...decide(problems, force) };
}

/** What a rollback is about to do, before anyone confirms it. */
export function rollbackSummary(s) {
  const rows = [
    ['Action', `roll phones on ${s.target} back to the code inside their APK (rollBackToEmbedded)`],
    [
      'Rollback source',
      `the ${s.target} APK's embedded code${s.apkCommit ? `, built from ${s.apkCommit}` : ''} (nothing new is published)`,
    ],
    ['Target version', `${s.target} (runtime version, policy appVersion)`],
    ['Channel', `release ${s.channel}, manifest-${s.target}.json`],
    ['Phones install', s.installedApk ?? 'unknown'],
    ['Replaces', s.replaces ?? 'nothing found (no manifest for this version, or it could not be read)'],
    ['From', `${s.branch} at ${s.commit}${s.remoteRefs?.length ? ` (on ${s.remoteRefs.join(', ')})` : ''}`],
  ];
  const w = Math.max(...rows.map(([k]) => k.length));
  return ['Rollback:', ...rows.map(([k, v]) => `  ${k.padEnd(w)}  ${v}`)].join('\n');
}

const lines = (s) =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
const short = (h) => (h ? String(h).slice(0, 12) : 'none');
const firstLine = (e) => String(e?.stderr || e?.message || e).split('\n')[0];
