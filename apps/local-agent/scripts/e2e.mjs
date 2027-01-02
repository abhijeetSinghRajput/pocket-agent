#!/usr/bin/env node
// Runs the real-process e2e suites (test/e2e/*) in parallel, each in its own isolation (temp root,
// npm prefix, hashed Task Scheduler tasks), and prints one summary table. See
// docs/reliability-testing.md.
//
//   node scripts/e2e.mjs [--timing fast|real] [--suites a,b,c] [--pkg <tgz>] [--old-pkg <tgz>]
//                        [--concurrency N] [--timeout-min N] [--project <dir>] [--list] [--dry-run]
//
//   --timing       fast (default): short deliberate waits, for routine regression.
//                  real: the design's waits, for the final run before a release.
//   --suites       comma-separated, default: every suite but real-claude-turn-end.
//   --pkg          the packaged agent to test. Default: built now (scripts/pack-npm.mjs + npm pack)
//                  into %TEMP%\pa-e2e-pkgs. The "newer" (version+1, -p0test) and "broken"
//                  (version+2, -broken, a cli.js that exits 1) variants are made from it there.
//   --old-pkg      deploy-rehearsal-supervised only: the version deployed over (default: the base).
//   --prehost-pkg  upgrade-prehost-e2e only: a version before supervision and session hosts (< 3.16)
//                  upgraded from. Default: --old-pkg when it is one, else `npm pack
//                  @mrcodium/pocket-agent@3.15.9` (kept in %TEMP%\pa-e2e-pkgs\prehost-3.15.9).
//   --legacy-pkg   session-host-stop-e2e only: an older package whose session hosts end their chats
//                  on any "stopped" (before 3.18). Default: the 3.17.1 package kept in
//                  %APPDATA%\PocketAgent\deploy-3.17.1 (only read: npm installs it into the run's own prefix).
//   --project      real-claude-turn-end only: the throwaway project folder (needs POCKET_AGENT_CLAUDE_PATH).
//   --concurrency  suites at a time (default 4), lowered to what fits in memory, and to 1 when a live
//                  Pocket Agent runs on this PC (--allow-live-pc-concurrency to override, never default).
//   --reserve-mb   memory kept free for everything else on the PC (default 3072). A suite starts only
//                  when its estimate fits above it; the runner waits (up to --memory-wait-min, default
//                  15) and fails the suite as "not run: not enough memory" rather than thrash the PC.
//   --timeout-min  a suite running longer is ended and its leftovers swept (default 240).
//
// The suites against the real API (guardian-api-e2e, guardian-actions-e2e, guardian-repairs-e2e, guardian-node-missing-e2e, hooked-sessions-e2e,
// delivery-e2e) need the API's environment from this process: DATABASE_URL and REDIS_URL (local
// Mongo + Redis); NODE_ENV defaults to "test" and WEB_ORIGINS to http://localhost:3000 when unset.
//
// Logs: %TEMP%\pa-e2e-logs\<suite>.log. Exit code 1 when any suite failed or did not finish.
// Nothing here touches the live Pocket Agent: only roots the suites announce ("root <path>") are
// swept, and only tasks whose XML / processes whose command line name such a root.
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { freeMb, livePocketAgent, mayStart, planConcurrency, suiteMemoryMb } from './e2e-resources.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AGENT_DIR = path.resolve(HERE, '..');
const E2E_DIR = path.join(AGENT_DIR, 'test', 'e2e');
const TSX = path.join(AGENT_DIR, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const NPM_CLI = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const PKGS_DIR = path.join(os.tmpdir(), 'pa-e2e-pkgs');
const LOGS_DIR = path.join(os.tmpdir(), 'pa-e2e-logs');
// Windows' own bsdtar (a GNU tar earlier on PATH, e.g. Git's, reads "C:" as a remote host).
const TAR =
  process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
/** Task names a suite may create; the live install's ("Pocket Agent", "Pocket Agent Guardian", "Pocket Agent recovery") never match. */
const OWN_TASK_NAME = /^Pocket Agent (Guardian |rehearsal recovery )?[0-9a-f]{8}$/i;

const SUITES = {
  'reliability-e2e': {
    about: 'P0: supervision, crashes, job objects, duplicate starts, stop/restart from inside, auth failures, outage, update/rollback, revocation',
    needs: ['base', 'newer', 'broken'],
    args: (p) => [p.base, p.newer, p.broken],
  },
  'session-host-e2e': {
    about: 'Session hosts (Claude Code + Codex stand-ins): turns survive crashes, tree kills, job objects, outages, updates; exactly once',
    needs: ['base', 'newer'],
    args: (p) => [p.base, p.newer],
  },
  'session-host-stop-e2e': {
    about: 'Stop (chats kept) / Start, prolonged, turns running in both stand-ins, also in hosts of an older version kept through an update; Stop All ends them',
    file: 'session-host-e2e',
    needs: ['base', 'legacy'],
    // (session-host-e2e's <newer.tgz> is not used in this mode)
    args: (p) => [p.base, p.base, '--stop-cycle', p.legacy],
  },
  'guardian-e2e': {
    about: 'Guardian G1 against a fake backend: self-healing of tasks/processes, rollback of a damaged runtime, cut-short update, revocation',
    needs: ['base', 'newer'],
    args: (p) => [p.base, p.newer],
  },
  'guardian-api-e2e': {
    about: 'Guardian G1b against the real API: signed heartbeats, its own channel, recovery with the API unreachable, revocation',
    needs: ['base'],
    api: true,
    args: (p) => [p.base],
  },
  'guardian-actions-e2e': {
    about: 'Guardian G2 against the real API: remote status/stop/start/restart/repair/diagnostics/stop-all with the runtime unavailable',
    needs: ['base'],
    api: true,
    args: (p) => [p.base],
  },
  'guardian-repairs-e2e': {
    about: 'Guardian G3 against the real API (own database) and a fake npm registry: step-up, rollback, reinstall/update (verified, rolled back, refused), reset-state-file, fix-api-url, key separation, signed revocation, raw diagnostics',
    needs: ['base'],
    api: true,
    args: (p) => [p.base],
  },
  'guardian-node-missing-e2e': {
    about: "Go Guardian only (GUARDIAN_IMPL=go): the PC's Node deleted: node-missing reported, a pinned runtime provisioned from the signed manifest (a tampered zip refused), the supervisor task switched to it, back online; then back on the system Node",
    needs: ['base'],
    api: true,
    args: (p) => [p.base],
  },
  'delivery-e2e': {
    about: 'Message delivery against the real API: queued, across restarts and kills, retried, held while offline; each runs once',
    needs: ['base'],
    api: true,
    args: (p) => [p.base],
  },
  'fresh-install-e2e': {
    about: "A new user's install: npm install -g into an empty prefix, connect <code> against the real API, supervised, Node Guardian by default, first chat, remote approval, uninstall",
    needs: ['base'],
    api: true,
    args: (p) => [p.base],
  },
  'hooked-sessions-e2e': {
    about: 'Editor sessions running our hooks, real API + hook relay: reconnected after restart, crash, update and Guardian recovery with no new hook; unproven hooks never trusted; messages and approvals exactly once',
    needs: ['base', 'newer'],
    api: true,
    args: (p) => [p.base, p.newer],
  },
  'deploy-rehearsal-supervised': {
    about: 'scripts/deploy-live.ps1 -ViaUpdate + recover-live.ps1 on an isolated copy: deploy, broken package, deploy killed half-way',
    needs: ['base', 'newer', 'broken'],
    args: (p) => [p.old ?? p.base, p.newer, p.broken, p.newerVersion],
  },
  'upgrade-prehost-e2e': {
    about: 'Upgrade from a version before supervision/session hosts (3.15.9): its own `update`, npm install -g + sign-in / start / restart, a pre-host Codex turn running; real API',
    needs: ['base', 'prehost'],
    api: true,
    args: (p) => [p.prehost, p.base],
  },
  'real-claude-turn-end': {
    about: 'The REAL Claude Code CLI (PC sign-in, haiku): a message landing as a background task ends completes only after its answer',
    needs: [],
    optional: true,
    args: (p, o) => [o.project],
  },
};
const DEFAULT_SUITES = Object.keys(SUITES).filter((s) => !SUITES[s].optional);

// ── Arguments ──
const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes(`--${name}`);
if (flag('help') || flag('h')) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').filter((l) => l.startsWith('//')).map((l) => l.slice(3)).join('\n'));
  process.exit(0);
}
if (flag('list')) {
  for (const [name, s] of Object.entries(SUITES))
    console.log(`${name.padEnd(30)} ${s.api ? '[real API] ' : ''}${s.optional ? '[opt-in] ' : ''}${s.about}`);
  process.exit(0);
}
const timing = opt('timing', 'fast');
if (!['fast', 'real'].includes(timing)) fail(`--timing must be fast or real (got "${timing}")`);
const suites = (opt('suites', '') || DEFAULT_SUITES.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
for (const s of suites) if (!SUITES[s]) fail(`unknown suite "${s}" (see --list)`);
const requested = Math.max(1, Number(opt('concurrency', '4')) || 4);
const reserveMb = Math.max(0, Number(opt('reserve-mb', '3072')) || 0);
const memoryWaitMs = Math.max(0, Number(opt('memory-wait-min', '15')) || 0) * 60_000;
const livePc = livePocketAgent();
const needOf = (name) => suiteMemoryMb(name, { api: !!SUITES[name]?.api, timing });
const concurrency = planConcurrency({
  requested,
  freeMb: freeMb(),
  reserveMb,
  perSuiteMb: Math.max(...suites.map(needOf)),
  livePc,
  allowLivePc: flag('allow-live-pc-concurrency'),
});
const timeoutMs = Math.max(1, Number(opt('timeout-min', '240')) || 240) * 60_000;
const dryRun = flag('dry-run');
const project = opt('project', '');
if (suites.includes('real-claude-turn-end') && (!project || !process.env.POCKET_AGENT_CLAUDE_PATH))
  fail('real-claude-turn-end needs --project <dir> and POCKET_AGENT_CLAUDE_PATH');
if (suites.some((s) => SUITES[s].api) && !(process.env.DATABASE_URL && process.env.REDIS_URL))
  fail(
    `${suites.filter((s) => SUITES[s].api).join(', ')} run against the real API and need DATABASE_URL and REDIS_URL in this environment, e.g.\n` +
      '  NODE_ENV=test DATABASE_URL="mongodb://127.0.0.1:57019/pocket_agent?replicaSet=rs0&directConnection=true" REDIS_URL="redis://127.0.0.1:56380" WEB_ORIGINS=http://localhost:3000',
  );
if (!existsSync(TSX)) fail(`tsx not installed at ${TSX} (run pnpm install)`);

function fail(msg) {
  console.error(`e2e: ${msg}`);
  process.exit(2);
}
const log = (m) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
const run = (cmd, args, options = {}) =>
  new Promise((resolve) =>
    execFile(cmd, args, { windowsHide: true, maxBuffer: 64 << 20, timeout: 900_000, ...options }, (e, so, se) =>
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${so}${se}` }),
    ),
  );
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtDuration = (ms) => {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
};

// ── Packages ──
mkdirSync(PKGS_DIR, { recursive: true });
mkdirSync(LOGS_DIR, { recursive: true });
const needs = new Set(suites.flatMap((s) => SUITES[s].needs));
const pkgs = { base: null, newer: null, broken: null, old: null, newerVersion: null };

async function buildBase() {
  log('building the package (scripts/pack-npm.mjs + npm pack)…');
  const b = await run(process.execPath, [path.join(AGENT_DIR, 'scripts', 'pack-npm.mjs')], { cwd: AGENT_DIR });
  if (b.code !== 0) fail(`pack-npm failed:\n${b.out}`);
  const npmDir = path.join(AGENT_DIR, 'npm');
  const pkg = JSON.parse(readFileSync(path.join(npmDir, 'package.json'), 'utf8'));
  const p = await run(process.execPath, [NPM_CLI, 'pack', '--pack-destination', PKGS_DIR, '--loglevel=error'], { cwd: npmDir });
  if (p.code !== 0) fail(`npm pack failed:\n${p.out}`);
  const tgz = path.join(PKGS_DIR, `${pkg.name.replace(/^@/, '').replace('/', '-')}-${pkg.version}.tgz`);
  if (!existsSync(tgz)) fail(`npm pack did not produce ${tgz}:\n${p.out}`);
  log(`built ${pkg.name}@${pkg.version} → ${tgz}`);
  return tgz;
}

/** The base package with a bumped version (newer: +1 -p0test; broken: +2 -broken and a cli.js that exits 1). */
async function makeVariant(base, kind) {
  const stem = path.basename(base).replace(/\.tgz$/, '');
  const dir = path.join(PKGS_DIR, stem, kind);
  const existing = existsSync(dir) ? readdirSync(dir).find((n) => n.endsWith('.tgz')) : undefined;
  // Reused only if made from these very bytes: two builds share a version (and so this folder), and
  // an older base file next to a newer variant of other code must not pass (1 Jan 2027).
  const baseSha = createHash('sha256').update(readFileSync(base)).digest('hex');
  const shaFile = path.join(dir, 'base.sha256');
  if (existing && existsSync(shaFile) && readFileSync(shaFile, 'utf8').trim() === baseSha) {
    const v = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).version;
    log(`${kind}: reusing ${path.join(dir, existing)} (${v})`);
    return { tgz: path.join(dir, existing), version: v };
  }
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const x = await run(TAR, ['-xzf', base, '-C', dir, '--strip-components=1']);
  if (x.code !== 0) fail(`extracting ${base} failed:\n${x.out}`);
  const pkgFile = path.join(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(pkg.version);
  if (!m) fail(`cannot bump version "${pkg.version}"`);
  const bump = kind === 'newer' ? 1 : 2;
  pkg.version = `${m[1]}.${m[2]}.${Number(m[3]) + bump}-${kind === 'newer' ? 'p0test' : 'broken'}`;
  writeFileSync(pkgFile, JSON.stringify(pkg, null, 2) + '\n');
  if (kind === 'broken') writeFileSync(path.join(dir, 'dist', 'cli.js'), '#!/usr/bin/env node\nprocess.exit(1);\n');
  const p = await run(process.execPath, [NPM_CLI, 'pack', '--pack-destination', dir, '--loglevel=error'], { cwd: dir });
  if (p.code !== 0) fail(`npm pack (${kind}) failed:\n${p.out}`);
  const tgz = readdirSync(dir).find((n) => n.endsWith('.tgz'));
  if (!tgz) fail(`npm pack (${kind}) produced no tgz in ${dir}`);
  writeFileSync(shaFile, baseSha + '\n');
  log(`${kind}: ${path.join(dir, tgz)} (${pkg.version})`);
  return { tgz: path.join(dir, tgz), version: pkg.version };
}

if (needs.has('base')) {
  const given = opt('pkg', '');
  pkgs.base = given ? path.resolve(given) : await buildBase();
  if (!existsSync(pkgs.base)) fail(`package not found: ${pkgs.base}`);
  const old = opt('old-pkg', '');
  if (old) {
    pkgs.old = path.resolve(old);
    if (!existsSync(pkgs.old)) fail(`--old-pkg not found: ${pkgs.old}`);
  }
  if (needs.has('newer')) {
    const v = await makeVariant(pkgs.base, 'newer');
    pkgs.newer = v.tgz;
    pkgs.newerVersion = v.version;
  }
  if (needs.has('broken')) pkgs.broken = (await makeVariant(pkgs.base, 'broken')).tgz;
}
if (needs.has('prehost')) {
  const given = opt('prehost-pkg', '');
  const old = opt('old-pkg', '');
  const isPrehost = (tgz) => {
    const m = /-(\d+)\.(\d+)\.\d+[^\\/]*\.tgz$/.exec(tgz);
    return !!m && (Number(m[1]) < 3 || (Number(m[1]) === 3 && Number(m[2]) < 16));
  };
  if (given) pkgs.prehost = path.resolve(given);
  else if (old && isPrehost(old)) pkgs.prehost = path.resolve(old);
  else {
    const dir = path.join(PKGS_DIR, 'prehost-3.15.9');
    const tgz = path.join(dir, 'mrcodium-pocket-agent-3.15.9.tgz');
    if (!existsSync(tgz)) {
      mkdirSync(dir, { recursive: true });
      const p = await run(
        process.execPath,
        [NPM_CLI, 'pack', '@mrcodium/pocket-agent@3.15.9', '--pack-destination', dir, '--loglevel=error'],
        { cwd: dir },
      );
      if (p.code !== 0 || !existsSync(tgz)) fail(`npm pack @mrcodium/pocket-agent@3.15.9 failed:\n${p.out}`);
    }
    pkgs.prehost = tgz;
  }
  if (!existsSync(pkgs.prehost)) fail(`--prehost-pkg not found: ${pkgs.prehost}`);
  log(`prehost: ${pkgs.prehost}`);
}
if (needs.has('legacy')) {
  pkgs.legacy = path.resolve(
    opt('legacy-pkg', '') ||
      path.join(process.env.APPDATA ?? '', 'PocketAgent', 'deploy-3.17.1', 'mrcodium-pocket-agent-3.17.1.tgz'),
  );
  if (!existsSync(pkgs.legacy)) fail(`--legacy-pkg not found: ${pkgs.legacy}`);
}

// ── Sweeping what a suite announced as its root (only that) ──
async function sweepRoot(root) {
  const notes = [];
  if (!root || root.length < 8) return notes;
  const has = (s) => s.toLowerCase().includes(root.toLowerCase());
  const list = await run('schtasks.exe', ['/Query', '/FO', 'CSV', '/NH']);
  for (const line of list.out.split(/\r?\n/)) {
    const name = /^"\\?([^"]*)"/.exec(line)?.[1];
    if (!name || !OWN_TASK_NAME.test(name)) continue;
    const xml = await run('schtasks.exe', ['/Query', '/TN', name, '/XML']);
    if (xml.code === 0 && has(xml.out)) {
      await run('schtasks.exe', ['/Delete', '/TN', name, '/F']);
      notes.push(`task "${name}" removed`);
    }
  }
  const procs = await run('powershell.exe', [
    '-NoProfile',
    '-Command',
    `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf('${root.replace(/'/g, "''")}', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.ProcessId -ne $PID -and $_.ProcessId -ne ${process.pid} } | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`,
  ]);
  for (const l of procs.out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
    const [pid, name] = l.split(/\s+/);
    if (Number(pid) > 0) {
      await run('taskkill.exe', ['/PID', pid, '/T', '/F']);
      notes.push(`${name}(${pid}) ended`);
    }
  }
  if (existsSync(root)) {
    await sleep(500);
    try {
      rmSync(root, { recursive: true, force: true });
      notes.push('folder removed');
    } catch (e) {
      notes.push(`folder kept (${e.code ?? e.message})`);
    }
  }
  return notes;
}

// ── Running ──
const running = new Map(); // name → child
let interrupted = false;
const results = [];

function parse(output, code) {
  const roots = [...output.matchAll(/^\d{2}:\d{2}:\d{2} root (.+)$/gm)].map((m) => m[1].trim());
  const totals = [...output.matchAll(/(\d+)\/(\d+) (?:scenarios )?passed/g)];
  const passFail = [...output.matchAll(/^(PASS|FAIL) {2}(.+)$/gm)];
  let passed, total;
  if (totals.length) {
    passed = Number(totals.at(-1)[1]);
    total = Number(totals.at(-1)[2]);
  } else {
    total = passFail.length;
    passed = passFail.filter((m) => m[1] === 'PASS').length;
  }
  const failures = passFail.filter((m) => m[1] === 'FAIL').map((m) => m[2].trim());
  if (code !== 0 && !failures.length) {
    const last = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1) ?? '';
    failures.push(`exited ${code}${total ? '' : ' before any result'}: ${last.slice(0, 160)}`);
  }
  return { roots, passed, total, failures };
}

/** Memory promised to suites now running (their estimates), so two never start into the same gap. */
let promisedMb = 0;

/** Waits until a suite fits in memory above the reserve; false after memoryWaitMs. */
async function waitForMemory(name) {
  const need = needOf(name);
  const t0 = Date.now();
  let told = 0;
  for (;;) {
    const free = freeMb() - promisedMb;
    if (mayStart({ freeMb: free, reserveMb, needMb: need })) return true;
    if (Date.now() - t0 >= memoryWaitMs) return false;
    if (Date.now() - told >= 60_000) {
      told = Date.now();
      log(`waiting for memory before ${name}: ${free} MB available, needs ${need} MB + ${reserveMb} MB reserve`);
    }
    await new Promise((r) => setTimeout(r, 5_000));
  }
}

async function runSuite(name) {
  if (!dryRun && !(await waitForMemory(name))) {
    log(`✗ ${name}: not run: not enough memory (${freeMb()} MB available; reserve ${reserveMb} MB)`);
    results.push({ name, passed: 0, total: 0, failures: ['not run: not enough memory'], code: 1, ms: 0, logFile: '', swept: [] });
    return;
  }
  const need = dryRun ? 0 : needOf(name);
  promisedMb += need;
  try {
    return await runSuiteNow(name);
  } finally {
    promisedMb -= need;
  }
}

async function runSuiteNow(name) {
  const spec = SUITES[name];
  const args = spec.args(pkgs, { project });
  const env = { ...process.env, E2E_TIMING: timing };
  if (spec.api) {
    env.NODE_ENV ??= 'test';
    env.WEB_ORIGINS ??= 'http://localhost:3000';
  }
  const logFile = path.join(LOGS_DIR, `${name}.log`);
  const cmd = [process.execPath, TSX, path.join(E2E_DIR, `${spec.file ?? name}.ts`), ...args];
  if (dryRun) {
    console.log(`${name}: E2E_TIMING=${timing} ${cmd.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`);
    return;
  }
  const t0 = Date.now();
  log(`▶ ${name} (log: ${logFile})`);
  const out = createWriteStream(logFile);
  out.write(`# ${new Date().toISOString()} E2E_TIMING=${timing}\n# ${cmd.join(' ')}\n`);
  let text = '';
  const child = spawn(cmd[0], cmd.slice(1), { cwd: AGENT_DIR, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  running.set(name, child);
  for (const s of [child.stdout, child.stderr])
    s.on('data', (d) => {
      text += d.toString();
      out.write(d);
    });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    log(`${name}: no result after ${fmtDuration(timeoutMs)}, ending it`);
    run('taskkill.exe', ['/PID', String(child.pid), '/T', '/F']);
  }, timeoutMs);
  const code = await new Promise((resolve) => child.on('exit', (c) => resolve(c ?? 1)));
  clearTimeout(timer);
  running.delete(name);
  await new Promise((r) => out.end(r));
  const r = parse(text, code);
  if (timedOut) r.failures.unshift(`ended by the runner after ${fmtDuration(timeoutMs)}`);
  if (interrupted) r.failures.unshift('interrupted');
  // Whatever the suite left behind under its own root (normally nothing: it cleans up itself).
  const swept = [];
  for (const root of new Set(r.roots)) swept.push(...(await sweepRoot(root)));
  const result = { name, ...r, code, ms: Date.now() - t0, logFile, swept };
  results.push(result);
  const ok = !r.failures.length && code === 0;
  log(`${ok ? '✓' : '✗'} ${name}: ${r.passed}/${r.total} passed in ${fmtDuration(result.ms)}${swept.length ? ` (swept: ${swept.join(', ')})` : ''}`);
  return result;
}

process.on('SIGINT', async () => {
  if (interrupted) return;
  interrupted = true;
  log(`interrupted: ending ${running.size} running suite(s)…`);
  for (const [, child] of running) await run('taskkill.exe', ['/PID', String(child.pid), '/T', '/F']);
});

log(
  `memory: ${freeMb()} MB available, reserve ${reserveMb} MB; concurrency ${concurrency}` +
    (concurrency < requested ? ` (asked ${requested}${livePc ? '; a live Pocket Agent runs on this PC' : ''})` : ''),
);
const queue = [...suites];
await Promise.all(
  Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length && !interrupted) await runSuite(queue.shift());
  }),
);
if (dryRun) process.exit(0);

// ── Summary ──
const col = (s, n) => String(s).padEnd(n);
const lines = [
  '',
  `${col('suite', 30)} ${col('passed', 8)} ${col('time', 8)} failures`,
  `${'-'.repeat(30)} ${'-'.repeat(8)} ${'-'.repeat(8)} ${'-'.repeat(40)}`,
];
for (const r of results) {
  const first = r.failures[0] ?? '';
  lines.push(`${col(r.name, 30)} ${col(`${r.passed}/${r.total}`, 8)} ${col(fmtDuration(r.ms), 8)} ${first}`);
  for (const f of r.failures.slice(1)) lines.push(`${' '.repeat(49)}${f}`);
}
const notRun = suites.filter((s) => !results.some((r) => r.name === s));
for (const s of notRun) lines.push(`${col(s, 30)} ${col('-', 8)} ${col('-', 8)} not run (interrupted)`);
const failed = results.filter((r) => r.failures.length || r.code !== 0).length + notRun.length;
lines.push('', `timing: ${timing}; logs: ${LOGS_DIR}; ${suites.length - failed}/${suites.length} suites passed`);
for (const r of results) if (r.swept.length) lines.push(`swept after ${r.name}: ${r.swept.join(', ')}`);
console.log(lines.join('\n'));
writeFileSync(path.join(LOGS_DIR, 'summary.txt'), lines.join('\n') + '\n');
process.exit(failed ? 1 : 0);
