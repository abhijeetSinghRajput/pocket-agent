#!/usr/bin/env node
// Preflight and post-check of a deploy rehearsal (CI and local alike; native Node, native paths).
//
// pre:  the validated beta files are the expected bytes (SHA256SUMS.txt + pinned hashes); the old
//       (and legacy) packages are the pinned ones with the right version; scripts/e2e.mjs --dry-run
//       makes the variants the suites will deploy, exactly as a run does, and each is verified
//       (scripts/verify-variant.mjs: only the intended change). Writes <report>/preflight.json.
// post: the beta files are unchanged, and the variants in the e2e package folder are the very files
//       verified by pre (same SHA-256), still valid. Writes <report>/post.json.
//
//   node scripts/rehearsal-preflight.mjs pre|post --beta-dir <dir> --beta-tgz <file name in it>
//        --expect-tgz <sha> --expect-exe <sha>
//        --old <tgz> [--expect-old <sha>] [--legacy <tgz> --expect-legacy-version <v>]
//        --suites <a,b> --report <dir>
// Exit 0 when everything holds, 1 otherwise (every problem is listed), 2 for bad arguments.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVariant, readTgz } from './verify-variant.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BETA_EXE = 'guardian.exe';
// Which variants a suite deploys (scripts/e2e.mjs SUITES[..].needs).
const VARIANTS_OF = {
  'deploy-rehearsal-supervised': ['newer', 'broken'],
  'session-host-e2e': ['newer'],
  'session-host-stop-e2e': [],
};

const mode = process.argv[2];
const opt = (n) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const usage = (m) => {
  console.error(`rehearsal-preflight: ${m}`);
  process.exit(2);
};
if (mode !== 'pre' && mode !== 'post') usage('first argument: pre or post');
for (const n of ['beta-dir', 'beta-tgz', 'expect-tgz', 'expect-exe', 'old', 'suites', 'report']) if (!opt(n)) usage(`--${n} is required`);
// The candidate's file (e.g. mrcodium-pocket-agent-3.18.4-beta.go.3.tgz): a name, not a path.
const BETA_TGZ = opt('beta-tgz');
if (!/^[\w.-]+\.tgz$/.test(BETA_TGZ)) usage('--beta-tgz is a .tgz file name in --beta-dir');
const suites = opt('suites').split(',').filter(Boolean);
for (const s of suites) if (!(s in VARIANTS_OF)) usage(`unknown suite ${s}`);
const reportDir = path.resolve(opt('report'));
mkdirSync(reportDir, { recursive: true });

const problems = [];
const report = { mode, at: new Date().toISOString(), suites, checks: [] };
const ok = (what, detail) => report.checks.push({ what, ok: true, ...detail });
const bad = (what, detail) => {
  problems.push(what);
  report.checks.push({ what, ok: false, ...detail });
};
const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const pkgVersion = (tgz) => JSON.parse(readTgz(tgz).get('package/package.json').toString('utf8')).version;

// 1. The beta files.
const betaDir = path.resolve(opt('beta-dir'));
const betaTgz = path.join(betaDir, BETA_TGZ);
{
  const sums = path.join(betaDir, 'SHA256SUMS.txt');
  if (!existsSync(sums)) bad('SHA256SUMS.txt present', { file: sums });
  else {
    for (const line of readFileSync(sums, 'utf8').split(/\r?\n/).filter(Boolean)) {
      const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
      if (!m) {
        bad('SHA256SUMS.txt line parses', { line });
        continue;
      }
      const f = path.join(betaDir, m[2]);
      const got = existsSync(f) ? sha(f) : null;
      (got === m[1] ? ok : bad)(`beta ${m[2]} matches SHA256SUMS.txt`, { expected: m[1], got });
    }
  }
  for (const [name, want] of [
    [BETA_TGZ, opt('expect-tgz')],
    [BETA_EXE, opt('expect-exe')],
  ]) {
    const f = path.join(betaDir, name);
    const got = existsSync(f) ? sha(f) : null;
    (got === want ? ok : bad)(`beta ${name} is the validated file`, { expected: want, got });
  }
}

// 2. The packages deployed over / kept alongside.
const oldTgz = path.resolve(opt('old'));
if (mode === 'pre') {
  const got = existsSync(oldTgz) ? sha(oldTgz) : null;
  const want = opt('expect-old');
  if (want) (got === want ? ok : bad)('old package is the pinned npm tarball', { file: oldTgz, expected: want, got });
  else if (!got) bad('old package present', { file: oldTgz });
  const v = got ? pkgVersion(oldTgz) : null;
  const named = /-(\d+\.\d+\.\d+[^\\/]*)\.tgz$/.exec(oldTgz)?.[1];
  (v && v === named ? ok : bad)('old package.json version matches its file name', { version: v, named });
  if (opt('legacy')) {
    const lt = path.resolve(opt('legacy'));
    const lv = existsSync(lt) ? pkgVersion(lt) : null;
    (lv === opt('expect-legacy-version') ? ok : bad)('legacy package version', {
      file: lt,
      expected: opt('expect-legacy-version'),
      got: lv,
      sha256: existsSync(lt) ? sha(lt) : null,
    });
  }
}

// 3. The variants.
const wanted = [...new Set(suites.flatMap((s) => VARIANTS_OF[s]))];
const preFile = path.join(reportDir, 'preflight.json');
if (wanted.length) {
  let found = {};
  if (mode === 'pre') {
    // The harness itself makes them (and says where): the files a run of these suites deploys.
    const args = [path.join(HERE, 'e2e.mjs'), '--dry-run', '--timing', 'real', '--concurrency', '1', '--pkg', betaTgz, '--old-pkg', oldTgz, '--suites', suites.join(',')];
    if (opt('legacy')) args.push('--legacy-pkg', path.resolve(opt('legacy')));
    const out = await new Promise((resolve) =>
      execFile(process.execPath, args, { cwd: path.dirname(HERE), windowsHide: true, maxBuffer: 16 << 20, timeout: 600_000 }, (e, so, se) =>
        resolve({ code: e ? (e.code ?? 1) : 0, text: `${so}${se}` }),
      ),
    );
    writeFileSync(path.join(reportDir, 'e2e-dry-run.txt'), out.text);
    if (out.code !== 0) bad('e2e.mjs --dry-run', { exit: out.code, tail: out.text.slice(-2000) });
    for (const kind of wanted) {
      const m = new RegExp(`^\\S+ ${kind}: (?:reusing )?(.+\\.tgz) \\(([^)]+)\\)$`, 'm').exec(out.text);
      if (m) found[kind] = { file: m[1], version: m[2] };
    }
  } else {
    const pre = existsSync(preFile) ? JSON.parse(readFileSync(preFile, 'utf8')) : null;
    if (!pre) bad('preflight.json present (post needs what pre verified)', { file: preFile });
    else found = pre.variants ?? {};
  }
  report.variants = {};
  for (const kind of wanted) {
    const v = found[kind];
    if (!v || !existsSync(v.file)) {
      bad(`${kind} variant made`, { file: v?.file ?? null });
      continue;
    }
    const digest = sha(v.file);
    if (mode === 'post')
      (digest === v.sha256 ? ok : bad)(`${kind} variant is the file pre verified`, { file: v.file, expected: v.sha256, got: digest });
    const r = compareVariant(readTgz(betaTgz), readTgz(v.file), kind);
    (r.ok ? ok : bad)(`${kind} variant: only the intended change`, r);
    report.variants[kind] = { file: v.file, version: r.variantVersion, sha256: digest };
  }
}

report.ok = problems.length === 0;
report.problems = problems;
writeFileSync(path.join(reportDir, mode === 'pre' ? 'preflight.json' : 'post.json'), `${JSON.stringify(report, null, 2)}\n`);
for (const c of report.checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.what}${c.ok ? '' : `: ${JSON.stringify({ ...c, what: undefined, ok: undefined })}`}`);
console.log(report.ok ? `${mode}: all ${report.checks.length} checks passed` : `${mode}: ${problems.length} check(s) failed`);
process.exit(report.ok ? 0 : 1);
