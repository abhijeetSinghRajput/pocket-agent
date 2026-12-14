// The over-the-air update's and rollback's preflight (scripts/ota-preflight.mjs): stale checkouts,
// wrong versions, uncommitted code, and what --force may and may not skip. Git cases run against real throwaway
// repositories (a bare "origin" and clones of it), nothing touches the network or the releases.
//
//   node --test "scripts/test/*.test.mjs"   (not an npm script: those change the native fingerprint)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { releaseSource } from '../release-env.mjs';
import {
  confirm,
  decide,
  FORCEABLE,
  fingerprintCheck,
  gitState,
  guard,
  parseArgs,
  refusal,
  releaseConfig,
  rollbackPhrase,
  rollbackPreflight,
  rollbackSummary,
  summary,
  versionCheck,
} from '../ota-preflight.mjs';

const CONFIG = `const config = {\n  version: '2.8.2',\n  runtimeVersion: { policy: 'appVersion' },\n};`;
const APK = { versionName: '2.8.2', versionCode: 17, fingerprint: 'fp-282', commit: 'abc' };
const ids = (problems) => problems.map((p) => p.id);

// ── throwaway git repositories
const scratch = mkdtempSync(path.join(os.tmpdir(), 'ota-preflight-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
const sh = (cwd, ...args) =>
  execFileSync(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim();
const gitIn = (cwd) => (args) => sh(cwd, ...args);
let n = 0;
/** A bare origin with one commit on main, and a fresh clone of it. */
function world() {
  const dir = path.join(scratch, `w${n++}`);
  const origin = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  mkdirSync(seed, { recursive: true });
  sh(dir, 'init', '--bare', origin);
  sh(seed, 'init');
  mkdirSync(path.join(seed, 'apps', 'mobile'), { recursive: true });
  writeFileSync(path.join(seed, 'apps', 'mobile', 'package-lock.json'), '{}');
  writeFileSync(path.join(seed, 'apps', 'mobile', 'app.ts'), 'one');
  sh(seed, 'add', '.');
  sh(seed, 'commit', '-m', 'one');
  sh(seed, 'remote', 'add', 'origin', origin);
  sh(seed, 'push', 'origin', 'main');
  const clone = (name) => {
    const at = path.join(dir, name);
    sh(dir, 'clone', '--quiet', origin, at);
    return at;
  };
  const commit = (at, file, text, push = true) => {
    writeFileSync(path.join(at, 'apps', 'mobile', file), text);
    sh(at, 'add', '.');
    sh(at, 'commit', '-m', text);
    if (push) sh(at, 'push', '--quiet', 'origin', 'HEAD');
  };
  return { origin, seed, clone, commit };
}

describe('stale checkouts', () => {
  it('passes a checkout that is current with origin/main and pushed', () => {
    const w = world();
    const me = w.clone('me');
    const s = gitState(gitIn(me));
    assert.deepEqual(s.problems, []);
    assert.equal(s.behind, 0);
    assert.equal(s.branch, 'main');
    assert.ok(s.remoteRefs.includes('origin/main'));
  });

  it('refuses a checkout behind origin/main, even when its own remote-tracking ref is old', () => {
    const w = world();
    const me = w.clone('me');
    // Someone else ships two commits; this clone hasn't fetched (the investigation's 62-commit case).
    w.commit(w.seed, 'app.ts', 'two');
    w.commit(w.seed, 'app.ts', 'three');
    const s = gitState(gitIn(me));
    assert.deepEqual(ids(s.problems), ['stale']);
    assert.equal(s.behind, 2);
    assert.match(s.problems[0].message, /2 commit\(s\) behind origin\/main/);
  });

  it('allows a feature branch that contains origin/main and is pushed', () => {
    const w = world();
    const me = w.clone('me');
    sh(me, 'checkout', '-q', '-b', 'feat/x');
    w.commit(me, 'app.ts', 'feature');
    const s = gitState(gitIn(me));
    assert.deepEqual(s.problems, []);
    assert.ok(s.remoteRefs.includes('origin/feat/x'));
  });

  it('refuses a commit that is on no remote branch and no pushed tag', () => {
    const w = world();
    const me = w.clone('me');
    w.commit(me, 'app.ts', 'local only', false);
    assert.deepEqual(ids(gitState(gitIn(me)).problems), ['unpushed']);
  });

  it('accepts a pushed tag on the commit, but not a tag that only exists locally', () => {
    const w = world();
    const me = w.clone('me');
    sh(me, 'checkout', '-q', '--detach');
    w.commit(me, 'app.ts', 'tagged', false);
    sh(me, 'tag', 'ota/2.8.2/1');
    assert.deepEqual(ids(gitState(gitIn(me)).problems), ['unpushed']);
    sh(me, 'push', '--quiet', 'origin', 'refs/tags/ota/2.8.2/1');
    const s = gitState(gitIn(me));
    assert.deepEqual(s.problems, []);
    assert.deepEqual(s.remoteRefs, ['tag ota/2.8.2/1']);
  });

  it('refuses a commit whose only remote branch was deleted on origin', () => {
    const w = world();
    const me = w.clone('me');
    sh(me, 'checkout', '-q', '-b', 'feat/gone');
    w.commit(me, 'app.ts', 'on a branch that goes away');
    sh(w.seed, 'push', '--quiet', 'origin', '--delete', 'feat/gone');
    // `me` still has origin/feat/gone locally until a pruning fetch.
    assert.deepEqual(ids(gitState(gitIn(me)).problems), ['unpushed']);
  });

  it('counts only origin, not another remote that has the commit', () => {
    const w = world();
    const me = w.clone('me');
    const fork = path.join(scratch, `fork${n++}.git`);
    sh(scratch, 'init', '--bare', '--quiet', fork);
    sh(me, 'remote', 'add', 'fork', fork);
    w.commit(me, 'app.ts', 'only on the fork', false);
    sh(me, 'push', '--quiet', 'fork', 'HEAD:refs/heads/x');
    sh(me, 'fetch', '--quiet', 'fork');
    assert.deepEqual(ids(gitState(gitIn(me)).problems), ['unpushed']);
  });

  it('keeps local-only tags (the fetch does not prune tags)', () => {
    const w = world();
    const me = w.clone('me');
    sh(me, 'tag', 'my-local-tag');
    gitState(gitIn(me));
    assert.equal(sh(me, 'tag', '--list', 'my-local-tag'), 'my-local-tag');
  });

  it('refuses when origin cannot be fetched (nothing else can be checked)', () => {
    const w = world();
    const me = w.clone('me');
    sh(me, 'remote', 'set-url', 'origin', path.join(scratch, 'nowhere.git'));
    const s = gitState(gitIn(me));
    assert.deepEqual(ids(s.problems), ['offline']);
  });
});

describe('dirty working trees', () => {
  it('passes a clean tree and returns its commit', () => {
    const w = world();
    const me = w.clone('me');
    assert.equal(releaseSource(me).commit, sh(me, 'rev-parse', 'HEAD'));
  });

  it('refuses a changed tracked file in the app', () => {
    const w = world();
    const me = w.clone('me');
    writeFileSync(path.join(me, 'apps', 'mobile', 'app.ts'), 'edited');
    const g = guard('dirty', () => releaseSource(me));
    assert.deepEqual(ids(g.problems), ['dirty']);
    assert.match(g.problems[0].message, /app\.ts/);
  });

  it('refuses a new untracked file in the app', () => {
    const w = world();
    const me = w.clone('me');
    writeFileSync(path.join(me, 'apps', 'mobile', 'new.ts'), 'new');
    assert.deepEqual(ids(guard('dirty', () => releaseSource(me)).problems), ['dirty']);
  });

  it('ignores changes outside what goes into the app', () => {
    const w = world();
    const me = w.clone('me');
    writeFileSync(path.join(me, 'notes.md'), 'scratch');
    assert.deepEqual(guard('dirty', () => releaseSource(me)).problems, []);
  });
});

describe('wrong versions', () => {
  it('passes when app.config.ts, package.json and the published APK agree', () => {
    const c = releaseConfig(CONFIG, '2.8.2');
    assert.deepEqual(c.problems, []);
    assert.equal(c.runtimeVersion, '2.8.2');
    assert.deepEqual(versionCheck({ version: '2.8.2', latestApk: APK }), []);
  });

  it('refuses an update for 2.7.0 when phones install 2.8.2 (the investigation)', () => {
    const p = versionCheck({ version: '2.7.0', latestApk: APK });
    assert.deepEqual(ids(p), ['version']);
    assert.match(p[0].message, /Phones install 2\.8\.2 .* this checkout is 2\.7\.0/);
  });

  it('refuses when the version the phone shows (--installed) differs', () => {
    assert.deepEqual(ids(versionCheck({ version: '2.8.2', latestApk: APK, installed: '2.8.1' })), [
      'version',
    ]);
  });

  it('refuses when the published APK cannot be read', () => {
    assert.deepEqual(ids(versionCheck({ version: '2.8.2', latestApk: null })), ['version']);
  });

  it('refuses app.config.ts and package.json disagreeing', () => {
    assert.deepEqual(ids(releaseConfig(CONFIG, '2.8.1').problems), ['config']);
  });

  it('refuses a runtime version that is not the app version', () => {
    const c = releaseConfig(CONFIG.replace("'appVersion'", "'fingerprint'"), '2.8.2');
    assert.deepEqual(ids(c.problems), ['config']);
    assert.equal(c.runtimeVersion, null);
  });
});

describe('native fingerprint', () => {
  it('passes when it matches the APK built on this PC', () => {
    const f = fingerprintCheck({
      version: '2.8.2',
      current: 'fp',
      local: { fingerprint: 'fp' },
      published: null,
    });
    assert.deepEqual(f.problems, []);
  });

  it('passes when it matches the fingerprint published with the APK (built on another PC)', () => {
    const f = fingerprintCheck({ version: '2.8.2', current: 'fp-282', local: null, published: 'fp-282' });
    assert.deepEqual(f.problems, []);
    assert.equal(f.recorded, 'fp-282');
  });

  it('refuses changed native parts', () => {
    const f = fingerprintCheck({ version: '2.8.2', current: 'new', local: null, published: 'fp-282' });
    assert.deepEqual(ids(f.problems), ['fingerprint']);
  });

  it('refuses when the local and published records disagree', () => {
    const f = fingerprintCheck({
      version: '2.8.2',
      current: 'a',
      local: { fingerprint: 'a' },
      published: 'b',
    });
    assert.ok(ids(f.problems).includes('fingerprint'));
  });

  it('reports a missing record as the one forceable problem', () => {
    const f = fingerprintCheck({ version: '2.8.2', current: 'fp', local: null, published: null });
    assert.deepEqual(ids(f.problems), ['fingerprint-unrecorded']);
    assert.equal(f.problems[0].forceable, true);
  });
});

describe('--force', () => {
  const all = [
    ...releaseConfig(CONFIG, '2.8.1').problems,
    { id: 'dirty', message: 'x', forceable: false },
    { id: 'lockfile', message: 'x', forceable: false },
    { id: 'stale', message: 'x', forceable: false },
    { id: 'unpushed', message: 'x', forceable: false },
    { id: 'offline', message: 'x', forceable: false },
    ...versionCheck({ version: '2.7.0', latestApk: APK }),
    ...fingerprintCheck({ version: '2.8.2', current: 'new', local: null, published: 'fp-282' }).problems,
  ];

  it('documents exactly one forceable check', () => {
    assert.deepEqual(Object.keys(FORCEABLE), ['fingerprint-unrecorded']);
  });

  it('never skips version, runtime, fingerprint, staleness, pushed, lockfile or dirty-tree checks', () => {
    const { blocking, bypassed } = decide(all, true);
    assert.deepEqual(bypassed, []);
    assert.deepEqual(
      ids(blocking).sort(),
      ['config', 'dirty', 'fingerprint', 'lockfile', 'offline', 'stale', 'unpushed', 'version'].sort(),
    );
  });

  it('skips a missing fingerprint record only when forced, and says so', () => {
    const missing = fingerprintCheck({
      version: '2.8.2',
      current: 'fp',
      local: null,
      published: null,
    }).problems;
    assert.deepEqual(ids(decide(missing, false).blocking), ['fingerprint-unrecorded']);
    const forced = decide(missing, true);
    assert.deepEqual(forced.blocking, []);
    assert.deepEqual(ids(forced.bypassed), ['fingerprint-unrecorded']);
    assert.match(summaryOf({ bypassed: forced.bypassed }), /FORCED\s+fingerprint-unrecorded/);
  });

  it('still blocks the rest when a forceable problem comes with others', () => {
    const missing = fingerprintCheck({
      version: '2.7.0',
      current: 'fp',
      local: null,
      published: null,
    }).problems;
    const mixed = [...missing, ...versionCheck({ version: '2.7.0', latestApk: APK })];
    const { blocking, bypassed } = decide(mixed, true);
    assert.deepEqual(ids(blocking), ['version']);
    assert.deepEqual(ids(bypassed), ['fingerprint-unrecorded']);
    assert.match(refusal(blocking), /\[version\]/);
  });

  it('is parsed as a flag, not part of the message; unknown options are refused', () => {
    assert.deepEqual(parseArgs(['--force', '--installed=2.8.2', 'Fix', 'login']), {
      force: true,
      yes: undefined,
      installed: '2.8.2',
      words: ['Fix', 'login'],
      message: 'Fix login',
    });
    assert.throws(() => parseArgs(['--forse', 'x']), /Unknown option --forse/);
  });
});

const summaryOf = (over = {}) =>
  summary({
    branch: 'main',
    commit: 'c0ffee',
    remoteRefs: ['origin/main'],
    version: '2.8.2',
    runtimeVersion: '2.8.2',
    channel: 'ota-updates',
    installedApk: '2.8.2',
    fingerprint: 'fp',
    recorded: 'fp',
    replaces: null,
    message: 'Fix login',
    ...over,
  });

describe('summary and confirmation', () => {
  it('shows branch, commit, versions, channel and fingerprint', () => {
    const text = summaryOf();
    for (const line of [
      /Branch\s+main/,
      /Commit\s+c0ffee \(on origin\/main\)/,
      /App version\s+2\.8\.2/,
      /Runtime version\s+2\.8\.2 \(policy appVersion\)/,
      /Channel\s+release ota-updates, manifest-2\.8\.2\.json/,
      /Native fingerprint\s+fp \(matches the APK\)/,
    ])
      assert.match(text, line);
  });

  it('publishes only when the typed answer is the version', async () => {
    await confirm({ version: '2.8.2', interactive: true, ask: async () => '2.8.2\n' });
    await assert.rejects(confirm({ version: '2.8.2', interactive: true, ask: async () => 'y' }), /Cancelled/);
  });

  it('without a terminal, needs --yes with the right version', async () => {
    await assert.rejects(confirm({ version: '2.8.2', interactive: false }), /--yes=2\.8\.2/);
    await assert.rejects(confirm({ version: '2.8.2', yes: '2.7.0', interactive: false }), /doesn't match/);
    await confirm({ version: '2.8.2', yes: '2.8.2', interactive: false });
  });
});

describe('rollback', () => {
  const config = releaseConfig(CONFIG, '2.8.2');
  const current = () => gitState(gitIn(world().clone('me')));
  const run = (over = {}) =>
    rollbackPreflight({
      words: [],
      config,
      state: current(),
      latestApk: APK,
      installed: undefined,
      force: false,
      ...over,
    });

  it('passes for the version phones install, from a current, pushed checkout', () => {
    const r = run();
    assert.equal(r.target, '2.8.2');
    assert.deepEqual(r.blocking, []);
    assert.deepEqual(run({ words: ['2.8.2'] }).blocking, []);
  });

  it('refuses a version phones do not install (rolling back 2.7.0 while phones run 2.8.2)', () => {
    const r = run({ words: ['2.7.0'] });
    assert.deepEqual(ids(r.blocking), ['version']);
    assert.match(r.blocking[0].message, /this rollback targets 2\.7\.0/);
  });

  it('refuses when the phone (--installed) runs another version', () => {
    assert.deepEqual(ids(run({ installed: '2.8.1' }).blocking), ['version']);
  });

  it('refuses a stale checkout', () => {
    const w = world();
    const me = w.clone('me');
    w.commit(w.seed, 'app.ts', 'newer');
    assert.deepEqual(ids(run({ state: gitState(gitIn(me)) }).blocking), ['stale']);
  });

  it('refuses an unpushed commit, and an unreachable origin', () => {
    const w = world();
    const me = w.clone('me');
    w.commit(me, 'app.ts', 'local only', false);
    assert.deepEqual(ids(run({ state: gitState(gitIn(me)) }).blocking), ['unpushed']);
    sh(me, 'remote', 'set-url', 'origin', path.join(scratch, 'gone.git'));
    assert.deepEqual(ids(run({ state: gitState(gitIn(me)) }).blocking), ['offline']);
  });

  it('refuses a bad runtime policy and more than a version', () => {
    const bad = releaseConfig(CONFIG.replace("'appVersion'", "'fingerprint'"), '2.8.2');
    assert.ok(ids(run({ config: bad }).blocking).includes('config'));
    assert.deepEqual(ids(run({ words: ['2.8.2', 'now'] }).blocking), ['usage']);
  });

  it('does not check fingerprints or the working tree: it ships no code', () => {
    const w = world();
    const me = w.clone('me');
    writeFileSync(path.join(me, 'apps', 'mobile', 'app.ts'), 'uncommitted');
    const r = run({ state: gitState(gitIn(me)), latestApk: { ...APK, fingerprint: undefined } });
    assert.deepEqual(r.blocking, []);
  });

  describe('--force', () => {
    it('is refused even when every check passes', () => {
      const r = run({ force: true });
      assert.deepEqual(ids(r.blocking), ['force']);
      assert.deepEqual(r.bypassed, []);
    });

    it('bypasses nothing: stale, unpushed, version and installed checks all still block', () => {
      const w = world();
      const me = w.clone('me');
      w.commit(w.seed, 'app.ts', 'newer');
      w.commit(me, 'app.ts', 'mine', false);
      const r = run({ state: gitState(gitIn(me)), words: ['2.7.0'], installed: '2.8.1', force: true });
      assert.deepEqual(ids(r.blocking).sort(), ['force', 'stale', 'unpushed', 'version', 'version'].sort());
      assert.deepEqual(r.bypassed, []);
      assert.match(refusal(r.blocking, 'Rollback'), /^Rollback not published: 5 check\(s\) failed/);
    });
  });

  it('shows the rollback source, target version and channel', () => {
    const text = rollbackSummary({
      target: '2.8.2',
      apkCommit: 'abc123',
      channel: 'ota-updates',
      installedApk: '2.8.2',
      replaces: 'Fix login (2026-12-13T19:26:25Z)',
      branch: 'main',
      commit: 'c0ffee',
      remoteRefs: ['origin/main'],
    });
    for (const line of [
      /Action\s+roll phones on 2\.8\.2 back to the code inside their APK \(rollBackToEmbedded\)/,
      /Rollback source\s+the 2\.8\.2 APK's embedded code, built from abc123 \(nothing new is published\)/,
      /Target version\s+2\.8\.2/,
      /Channel\s+release ota-updates, manifest-2\.8\.2\.json/,
      /Replaces\s+Fix login/,
      /From\s+main at c0ffee \(on origin\/main\)/,
    ])
      assert.match(text, line);
  });

  it("needs rollback-<version> typed back; an update's confirmation does not count", async () => {
    const base = { version: '2.8.2', phrase: rollbackPhrase('2.8.2'), action: 'publish this rollback' };
    await confirm({ ...base, interactive: true, ask: async () => 'rollback-2.8.2' });
    await assert.rejects(confirm({ ...base, interactive: true, ask: async () => '2.8.2' }), /Cancelled/);
    await assert.rejects(confirm({ ...base, yes: '2.8.2', interactive: false }), /must be rollback-2\.8\.2/);
    await assert.rejects(confirm({ ...base, interactive: false }), /--yes=rollback-2\.8\.2/);
    await confirm({ ...base, yes: 'rollback-2.8.2', interactive: false });
  });
});
