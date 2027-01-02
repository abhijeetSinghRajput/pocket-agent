// Real-process test of the upgrade a user on a version before supervision and session hosts makes
// (3.15.9, npm `latest` until 3.18.2) to the package under test, the ways such a user does it:
// its own `pocket-agent update` (3.15.9's code: asks the registry for `latest`, stops the agent,
// npm install -g, starts the new one), and a plain `npm install -g <package>` followed by a
// sign-in or a `pocket-agent start` / `restart`. Before each, 3.15.9 runs paired to the real API
// (this repo's, local Mongo + Redis) with a Codex chat whose turn is still running (the Codex
// stand-in, in 3.15.9's own process: no session host).
//
// After each: the new version online, one agent process, start at sign-in moved from 3.15.9's Run
// entry to the supervisor (supervisor copy + per-user task, Run entry gone) only where it was on,
// desired-state sane, the Guardian not installed and not turned on (intent guardian /
// guardianActions not "on"), the pre-host chat's turn ended (no hang), never run twice, and the
// chat usable again on the new version.
//
//   DATABASE_URL=... REDIS_URL=... npx tsx test/e2e/upgrade-prehost-e2e.ts <old-prehost.tgz> <package.tgz>
//   E2E_TIMING=fast|real: accepted for uniformity (no deliberate long waits here).
//
// Isolation as in the other suites (own root, home, profile, npm prefix and cache, hashed task
// names). 3.15.x's `autostart enable` and `disconnect` always use the live Run value
// ("PocketAgent"), so this suite never runs them: it writes the Run entry 3.15.x writes under this
// setup's own name (`autostartValueName`, what 3.16+ reads for a non-default state folder), and
// only disconnects with the new version. `pocket-agent update` gets its registry from a loopback
// server: the package under test as `latest`, everything else passed through to registry.npmjs.org.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { browser, createUserWithSession, pairDevice, startTestApp } from '../../../api/test/helpers.js';
import {
  autostartCommand,
  autostartCommandRegistered,
  autostartValueName,
  AUTOSTART_VALUE,
} from '../../src/autostart.js';
import { rawDesiredState, readDesiredState } from '../../src/desired-state.js';
import { guardianTaskName } from '../../src/guardian/paths.js';
import { queryLock } from '../../src/instance-lock.js';
import { readIntent } from '../../src/intent.js';
import { defaultAgentHome } from '../../src/paths.js';
import { ScheduledTask, taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';
import { listHosts } from '../../src/session-host/client.js';
import { cleanupIsolation, describeCleanup } from './cleanup.js';
import { describeTiming } from './timing.js';

const [oldTgz = '', newTgz = ''] = process.argv.slice(2);
if (!oldTgz || !newTgz || !existsSync(oldTgz) || !existsSync(newTgz))
  throw new Error('usage: upgrade-prehost-e2e.ts <old-prehost.tgz> <package.tgz>');
const FIX = path.join(import.meta.dirname, '..', 'fixtures');
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const TAR = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 600_000) =>
  new Promise<{ code: number; out: string }>((resolve) =>
    execFile(cmd, args, { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 64 << 20 }, (e, so, se) =>
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${so}${se}` }),
    ),
  );
function check(c: unknown, m: string): asserts c {
  if (!c) throw new Error(m);
}
async function waitFor(what: string, cond: () => boolean | Promise<boolean>, ms: number) {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out after ${Math.round(ms / 1000)} s waiting for ${what}`);
    await sleep(500);
  }
  return Date.now() - t0;
}
const olderThan = (v: string, major: number, minor: number) => {
  const [a = 0, b = 0] = v.split('-')[0]!.split('.').map(Number);
  return a < major || (a === major && b < minor);
};

// ── The package under test, and a loopback registry that serves it as `latest` ──
const pkgJson = (tgz: string) =>
  run(TAR, ['-xzOf', tgz, 'package/package.json'], process.env).then(
    (r) => JSON.parse(r.out) as { name: string; version: string } & Record<string, unknown>,
  );
const NEW = await pkgJson(newTgz);
const OLD = await pkgJson(oldTgz);
check(olderThan(OLD.version, 3, 16), `${OLD.version} is not a version before supervision (< 3.16)`);
const tgzBytes = readFileSync(newTgz);
const integrity = `sha512-${createHash('sha512').update(tgzBytes).digest('base64')}`;
const shasum = createHash('sha1').update(tgzBytes).digest('hex');
const registryHits: string[] = [];
const registry = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url ?? '/');
  registryHits.push(url);
  if (url === `/${NEW.name}`) {
    const manifest = {
      ...NEW,
      _id: `${NEW.name}@${NEW.version}`,
      dist: { tarball: `${REGISTRY}/-/under-test-${NEW.version}.tgz`, integrity, shasum },
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    return void res.end(
      JSON.stringify({
        _id: NEW.name,
        name: NEW.name,
        'dist-tags': { latest: NEW.version },
        versions: { [NEW.version]: manifest },
      }),
    );
  }
  if (url === `/-/under-test-${NEW.version}.tgz`) {
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': tgzBytes.length });
    return void res.end(tgzBytes);
  }
  // Anything else (the package's dependency): the public registry, read only.
  void fetch(`https://registry.npmjs.org${req.url}`, {
    headers: { accept: String(req.headers.accept ?? 'application/json') },
  })
    .then(async (r) => {
      const body = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/octet-stream' });
      res.end(body);
    })
    .catch((e: Error) => {
      res.writeHead(502).end(e.message);
    });
});
await new Promise<void>((r) => registry.listen(0, '127.0.0.1', r));
const REGISTRY = `http://127.0.0.1:${(registry.address() as net.AddressInfo).port}`;

// ── The real API ──
const t = await startTestApp({ offlineCheckMs: 2_000 });
const { cookie } = await createUserWithSession(t.ctx);
const post = (url: string, payload: Record<string, unknown>) =>
  t.app.inject({ method: 'POST', url, headers: browser(cookie), payload });
type Cmd = { id: string; status: string; error: string | null; sessionId: string | null };
const dbCommand = (id: string) => t.ctx.prisma.command.findUniqueOrThrow({ where: { id } });
const ENDED = ['Completed', 'Failed', 'Expired'];

interface Setup {
  root: string;
  home: string;
  prefix: string;
  cli: string;
  env: NodeJS.ProcessEnv;
  task: string;
  gTask: string;
  runName: string;
  autostart: boolean;
  deviceId: string;
  project: string;
}

const device = (s: Setup) => t.ctx.prisma.device.findUniqueOrThrow({ where: { id: s.deviceId } });
const onlineWith = async (s: Setup, v: string) => {
  const d = await device(s);
  return d.status === 'Online' && d.agentVersion === v;
};
const installed = async (s: Setup) => (await run(process.execPath, [s.cli, '--version'], s.env)).out.trim();
const runEntry = (name: string) => autostartCommandRegistered(undefined, name);
const taskExists = async (name: string) => (await run('schtasks.exe', ['/Query', '/TN', name], process.env)).code === 0;
const codexTurns = (s: Setup) => {
  let n = 0;
  for (const f of readdirSync(s.root).filter((x) => /^codex\.\d+$/.test(x)))
    n += (JSON.parse(readFileSync(path.join(s.root, f), 'utf8')) as { turnStart: number }).turnStart;
  return n;
};
/** Agent processes of this install (`cli.js start`, not the short-lived `--background` launcher). */
async function agentProcesses(s: Setup): Promise<number[]> {
  const r = await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${s.cli.replace(/'/g, "''")}') -and $_.CommandLine -match 'cli\\.js"?\\s+start(\\s|$)' -and $_.CommandLine -notmatch '--background' } | ForEach-Object { $_.ProcessId }`,
    ],
    process.env,
  );
  return r.out.split(/\s+/).filter(Boolean).map(Number);
}

async function setup(autostart: boolean): Promise<Setup> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pa-upgrade-'));
  log(`root ${root}`);
  const home = path.join(root, 'home');
  const profile = path.join(root, 'profile');
  const prefix = path.join(root, 'npm');
  const project = path.join(root, 'project');
  for (const d of [home, profile, project]) await mkdir(d, { recursive: true });
  const fakeCodex = path.join(root, 'fake-codex.cmd');
  await writeFile(fakeCodex, `@"${process.execPath}" "${path.join(FIX, 'fake-app-server.mjs')}" %*\r\n`);
  const agentEnv = {
    USERPROFILE: profile,
    HOME: profile,
    CLAUDE_CONFIG_DIR: path.join(profile, '.claude'),
    CODEX_HOME: path.join(profile, '.codex'),
    npm_config_prefix: prefix,
    CODEX_PATH: fakeCodex,
    FAKE_CODEX_SIGNED_IN: '1',
    FAKE_RELEASE: path.join(root, 'release'),
    FAKE_COUNTS: path.join(root, 'codex'),
    // Never Claude Code for real (no chat here uses it; 3.16+ reads this).
    POCKET_AGENT_CLAUDE_PATH: path.join(FIX, 'fake-claude.mjs'),
    FAKE_CLAUDE_LOG: path.join(root, 'claude'),
  };
  const env: NodeJS.ProcessEnv = { ...process.env, POCKET_AGENT_HOME: home, ...agentEnv };
  // NODE_ENV=test is for the API in this process; the PC agent runs as it does for users.
  for (const k of ['POCKET_AGENT_MANAGED_SESSION', 'POCKET_AGENT_RUNTIME_PID', 'POCKET_AGENT_SHELL_OWNER', 'NODE_ENV'])
    delete env[k];
  const task = taskName(home, defaultAgentHome());
  const gTask = guardianTaskName(home, defaultAgentHome());
  const runName = autostartValueName(home, defaultAgentHome());
  check(task !== 'Pocket Agent' && runName !== AUTOSTART_VALUE, 'would use the live task or Run entry');
  const i = await run(
    process.execPath,
    [npmCli, 'install', '-g', oldTgz, '--prefix', prefix, '--no-fund', '--no-audit', '--loglevel=error'],
    env,
  );
  const cli = path.join(prefix, 'node_modules', '@mrcodium', 'pocket-agent', 'dist', 'cli.js');
  check(i.code === 0 && existsSync(cli), `install ${OLD.version} failed: ${i.out.slice(-300)}`);
  const paired = await pairDevice(t, cookie);
  await writeFile(
    path.join(home, 'config.json'),
    JSON.stringify({
      apiUrl: t.baseUrl,
      deviceId: paired.deviceId,
      deviceName: 'upgrade-e2e',
      pairedAt: new Date().toISOString(),
    }),
  );
  await createSecretStore(home).save(paired.deviceSecret);
  await writeFile(
    path.join(home, 'policy.json'),
    JSON.stringify({ projects: [{ name: 'p', path: project }], folderAccess: 'allowed' }),
  );
  if (autostart) {
    // What 3.15.x's `autostart enable` leaves (here under this setup's own Run value name).
    const add = await run(
      'reg.exe',
      ['add', RUN_KEY, '/v', runName, '/t', 'REG_SZ', '/d', autostartCommand(process.execPath, cli), '/f'],
      process.env,
    );
    check(add.code === 0, `Run entry: ${add.out}`);
  }
  // The supervisor that replaces it must give the agent this isolated profile: 3.16+ keeps the env
  // of an existing supervisor.json when it sets up supervision (3.15.x never reads the file).
  await writeFile(
    path.join(home, 'supervisor.json'),
    JSON.stringify({ version: '0', nodePath: process.execPath, cliPath: cli, env: agentEnv }),
  );
  const s: Setup = { root, home, prefix, cli, env, task, gTask, runName, autostart, deviceId: paired.deviceId, project };
  await run(process.execPath, [cli, 'start', '--background'], env);
  await waitFor(`${OLD.version} online in the API`, () => onlineWith(s, OLD.version), 90_000);
  await waitFor(
    'Codex (signed in) and the project at the API',
    async () => {
      const d = await device(s);
      return (
        JSON.stringify(d.agents ?? []).includes('"signedIn":true') &&
        JSON.stringify(d.projects).includes(JSON.stringify(project).slice(1, -1))
      );
    },
    60_000,
  );
  return s;
}

/** A Codex chat on 3.15.x whose turn is still running (the stand-in waits for FAKE_RELEASE). */
async function runningChat(s: Setup): Promise<{ cmd: string; chat: string }> {
  const r = await post(`/devices/${s.deviceId}/sessions`, {
    provider: 'codex',
    projectPath: s.project,
    text: '[u1] long WAIT',
    idempotencyKey: randomUUID(),
  });
  check(r.statusCode === 201, `start chat: ${r.statusCode} ${r.body}`);
  const cmd = (r.json() as { command: Cmd }).command.id;
  await waitFor('the turn running on the PC', async () => (await dbCommand(cmd)).status === 'Executing' && codexTurns(s) === 1, 60_000);
  const chat = (await dbCommand(cmd)).sessionId;
  check(chat, 'no chat linked to the command');
  return { cmd, chat };
}

/** Everything that must hold once the new version runs. */
async function afterUpgrade(s: Setup, c: { cmd: string; chat: string }): Promise<string> {
  const parts: string[] = [];
  const online = await waitFor(`${NEW.version} online in the API`, () => onlineWith(s, NEW.version), 180_000);
  parts.push(`${NEW.version} online (+${Math.round(online / 1000)} s)`);
  check((await installed(s)) === NEW.version, `installed ${await installed(s)}`);
  // Start at sign-in: moved to the supervisor where it was on, never turned on by itself.
  if (s.autostart) {
    await waitFor('the supervisor task', () => taskExists(s.task), 60_000);
    await waitFor('the supervisor running', async () => (await queryLock(s.home, 'supervisor')).state === 'held', 150_000);
    check(!(await runEntry(s.runName)), `the ${OLD.version} Run entry is still there (two start mechanisms)`);
    const sup = JSON.parse(readFileSync(path.join(s.home, 'supervisor.json'), 'utf8')) as {
      version: string;
      cliPath: string;
      env?: Record<string, string>;
    };
    check(sup.version === NEW.version, `supervisor.json version ${sup.version}`);
    check(path.resolve(sup.cliPath) === path.resolve(s.cli), `supervisor.json cliPath ${sup.cliPath}`);
    check(sup.env?.['USERPROFILE'] === s.env['USERPROFILE'], 'supervisor.json lost the env');
    check(existsSync(path.join(s.home, 'supervisor', 'supervisor.js')), 'no supervisor copy in the state folder');
    const intent = readIntent(s.home);
    check(intent.supervision === 'on', `intent.supervision ${intent.supervision}`);
    parts.push('Run entry → supervisor task + supervisor copy, supervisor running');
  } else {
    await sleep(10_000);
    check(!(await taskExists(s.task)), 'a supervisor task was set up although start at sign-in was off');
    check(!(await runEntry(s.runName)), 'a Run entry appeared');
    check(readIntent(s.home).supervision !== 'on', 'supervision recorded as on');
    parts.push('start at sign-in stays off (no task, no Run entry)');
  }
  // One agent, holding the lock; the 3.15.x process gone.
  await sleep(5_000);
  const lock = await queryLock(s.home, 'agent');
  check(lock.state === 'held', `agent lock ${lock.state}`);
  const procs = await agentProcesses(s);
  check(procs.length === 1 && procs[0] === lock.info.pid, `agent processes ${procs.join(',')} (lock: ${lock.info.pid})`);
  // Desired state: running (or nothing recorded), no pause left behind.
  const raw = rawDesiredState(s.home);
  const ds = readDesiredState(s.home);
  check(ds.state === 'running', `desired state ${raw}`);
  check(!ds.pauseUntil || Date.parse(ds.pauseUntil) < Date.now(), `starts still paused: ${raw}`);
  parts.push(`one agent (PID ${lock.info.pid}); desired-state ${raw ? ds.state : 'none recorded'}`);
  // The Guardian: opt-in, never installed or turned on by an upgrade.
  check(!(await taskExists(s.gTask)), 'a Guardian task was installed');
  check((await queryLock(s.home, 'guardian')).state !== 'held', 'a Guardian runs');
  const i = readIntent(s.home);
  check(i.guardian !== 'on' && i.guardianActions !== 'on', `intent ${JSON.stringify(i)}`);
  parts.push(`Guardian off (guardian=${i.guardian ?? 'unset'}, guardianActions=${i.guardianActions ?? 'unset'})`);
  // The pre-host chat: its turn ended, not re-run, nothing doubled.
  // Not thrown at once: the rest (the chat going on) is checked too, then this fails the scenario.
  const hung = await waitFor('the 3.15.x turn to end', async () => ENDED.includes((await dbCommand(c.cmd)).status), 180_000)
    .then(() => null)
    .catch(async () => {
      const x = await dbCommand(c.cmd);
      return `the ${OLD.version} turn's command is still ${x.status} 3 min after ${NEW.version} came online (never resolved: no ack from the PC, and the API doesn't expire Executing commands); exec journal on the PC: ${existsSync(path.join(s.home, 'executing-commands.json')) ? readFileSync(path.join(s.home, 'executing-commands.json'), 'utf8') : 'none'}`;
    });
  const first = await dbCommand(c.cmd);
  check(codexTurns(s) === 1, `the 3.15.x turn ran ${codexTurns(s)}×`);
  const users = await t.ctx.prisma.chatMessage.count({ where: { sessionId: c.chat, role: 'user' } });
  check(users <= 1, `${users} user messages for one sent`);
  const sess = await t.ctx.prisma.agentSession.findUniqueOrThrow({ where: { id: c.chat } });
  await waitFor(
    'the chat not shown as running',
    async () => {
      const x = await t.ctx.prisma.agentSession.findUniqueOrThrow({ where: { id: c.chat } });
      return !['Running', 'Starting', 'WaitingForPermission'].includes(x.status);
    },
    120_000,
  ).catch(() => undefined);
  const sessAfter = await t.ctx.prisma.agentSession.findUniqueOrThrow({ where: { id: c.chat } });
  const stuckChat = ['Running', 'Starting', 'WaitingForPermission'].includes(sessAfter.status)
    ? `the chat still shows ${sessAfter.status} (was ${sess.status})`
    : null;
  parts.push(`3.15.x turn: command ${first.status}${first.error ? `:${first.error}` : ''}, ran once, ${users} user message, chat ${sessAfter.status}`);
  // The chat goes on with the new version (one more turn, once).
  await writeFile(s.env['FAKE_RELEASE']!, 'go');
  const ended = !['Running', 'Starting', 'WaitingForInput', 'WaitingForPermission'].includes(sessAfter.status);
  const next = ended
    ? await post(`/sessions/${c.chat}/resume`, { text: '[u2] after the upgrade', idempotencyKey: randomUUID() })
    : await post(`/sessions/${c.chat}/instructions`, { text: '[u2] after the upgrade', idempotencyKey: randomUUID() });
  check(next.statusCode === 201 || next.statusCode === 200, `follow-up: ${next.statusCode} ${next.body}`);
  const nextCmd = (next.json() as { command: Cmd }).command.id;
  await waitFor('the follow-up to end', async () => ENDED.includes((await dbCommand(nextCmd)).status), 120_000);
  const n = await dbCommand(nextCmd);
  check(n.status === 'Completed', `follow-up ended ${n.status}:${n.error}`);
  await sleep(3_000);
  check(codexTurns(s) === 2, `turns after the follow-up: ${codexTurns(s)} (expected 2)`);
  parts.push(`follow-up (${ended ? 'resume' : 'message'}) completed once on ${NEW.version}`);
  const old = await dbCommand(c.cmd);
  parts.push(`3.15.x command at the end: ${old.status}${old.error ? `:${old.error}` : ''}`);
  if (hung || stuckChat) throw new Error(`${[hung, stuckChat].filter(Boolean).join('; ')} [everything else held: ${parts.join('; ')}]`);
  return parts.join('; ');
}

async function teardown(s: Setup) {
  // 3.15.x's disconnect removes the live Run value ("PocketAgent"): only the new version's runs.
  const v = await installed(s).catch(() => '');
  if (v && !olderThan(v, 3, 16)) await run(process.execPath, [s.cli, 'disconnect', '--yes'], s.env).catch(() => undefined);
  await run('reg.exe', ['delete', RUN_KEY, '/v', s.runName, '/f'], process.env);
  await new ScheduledTask(s.task).remove().catch(() => false);
  for (const h of listHosts(s.home)) await run('taskkill.exe', ['/PID', String(h.pid), '/T', '/F'], process.env);
  for (const pid of await agentProcesses(s)) await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], process.env);
  log(describeCleanup(await cleanupIsolation(s.root, [s.task, s.gTask])));
  await sleep(1_000);
  await rm(s.root, { recursive: true, force: true }).catch(() => undefined);
}

const results: string[] = [];
async function scenario(name: string, autostart: boolean, upgrade: (s: Setup) => Promise<string>) {
  log(`▶ ${name}`);
  let s: Setup | null = null;
  try {
    s = await setup(autostart);
    const c = await runningChat(s);
    const how = await upgrade(s);
    const d = `${how}; ${await afterUpgrade(s, c)}`;
    results.push(`PASS  ${name}\n      ${d}`);
    log(`  ✓ ${d}`);
  } catch (e) {
    const tail = s && existsSync(path.join(s.home, 'agent.log'))
      ? readFileSync(path.join(s.home, 'agent.log'), 'utf8').split('\n').filter(Boolean).slice(-10).join(' | ')
      : '';
    results.push(`FAIL  ${name}\n      ${(e as Error).message}${tail ? `\n      agent.log: ${tail}` : ''}`);
    log(`  ✗ ${(e as Error).message}`);
    if (tail) log(`  agent.log: ${tail}`);
  } finally {
    if (s) await teardown(s);
  }
}

/** 3.15.x's own `pocket-agent update`, pointed at the loopback registry (cache in the run's root). */
async function ownUpdate(s: Setup): Promise<string> {
  const env = { ...s.env, npm_config_registry: `${REGISTRY}/`, npm_config_cache: path.join(s.root, 'npm-cache') };
  const t0 = Date.now();
  const r = await run(process.execPath, [s.cli, 'update'], env, 900_000);
  check(r.code === 0, `update exited ${r.code}: ${r.out.slice(-600)}`);
  check(registryHits.some((h) => h.includes(`under-test-${NEW.version}`)), 'the package was not downloaded from the loopback registry');
  const said = r.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1) ?? '';
  return `\`pocket-agent update\` (${OLD.version}'s code) in ${Math.round((Date.now() - t0) / 1000)} s: "${said}"`;
}
/** npm install -g of the package while 3.15.x keeps running (its code is already in memory). */
async function npmInstall(s: Setup): Promise<void> {
  const r = await run(
    process.execPath,
    [npmCli, 'install', '-g', newTgz, '--prefix', s.prefix, '--no-fund', '--no-audit', '--loglevel=error'],
    s.env,
    900_000,
  );
  check(r.code === 0, `npm install -g exited ${r.code}: ${r.out.slice(-400)}`);
  check((await installed(s)) === NEW.version, `installed ${await installed(s)}`);
}

try {
  log(describeTiming());
  log(`old ${OLD.version} (${oldTgz}); new ${NEW.version} (${newTgz}, ${integrity.slice(0, 20)}…); registry ${REGISTRY}`);

  await scenario(`${OLD.version} → new with its own \`pocket-agent update\`, a Codex turn running, start at sign-in on`, true, ownUpdate);

  await scenario(`${OLD.version} → new with its own \`pocket-agent update\`, start at sign-in off`, false, ownUpdate);

  await scenario(
    `\`npm install -g\` of the new package while ${OLD.version} runs a turn, then the next sign-in`,
    true,
    async (s) => {
      await npmInstall(s);
      await sleep(5_000);
      check(await onlineWith(s, OLD.version), `${OLD.version} (in memory) no longer online after npm install`);
      // A restart of the PC: the old agent ends, Windows runs the Run entry at sign-in.
      for (const pid of await agentProcesses(s)) await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], process.env);
      const cmd = await runEntry(s.runName);
      check(cmd, 'no Run entry to run at sign-in');
      const m = /^"([^"]+)"\s+--headless\s+"([^"]+)"\s+"([^"]+)"\s+(.*)$/.exec(cmd);
      check(m, `unexpected Run entry: ${cmd}`);
      await run(m[1]!, ['--headless', m[2]!, m[3]!, ...m[4]!.split(/\s+/)], s.env, 60_000);
      return `npm install -g while ${OLD.version} ran (it stayed online), then sign-in ran the Run entry`;
    },
  );

  await scenario(
    `\`npm install -g\` while ${OLD.version} runs a turn, then \`pocket-agent start\` and \`restart\` from the new code`,
    true,
    async (s) => {
      await npmInstall(s);
      const before = await agentProcesses(s);
      const st = await run(process.execPath, [s.cli, 'start', '--background'], s.env, 120_000);
      await sleep(10_000);
      const during = await agentProcesses(s);
      check(during.length === 1, `\`start\` with ${OLD.version} running: agent processes ${during.join(',')} (before ${before.join(',')})`);
      const rs = await run(process.execPath, [s.cli, 'restart'], s.env, 300_000);
      check(rs.code === 0, `restart exited ${rs.code}: ${rs.out.slice(-400)}`);
      const said = (x: string) => x.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).at(-1) ?? '';
      return `\`start\` with ${OLD.version} still running: "${said(st.out)}" (one agent); \`restart\`: "${said(rs.out)}"`;
    },
  );
  // Control, no upgrade: what 3.15.x itself does with a turn running when it restarts (stop +
  // start: it has no `restart`). Recorded, not asserted: it tells an upgrade problem from an old one.
  {
    const name = `control: ${OLD.version} stopped and started again (no upgrade) with a Codex turn running`;
    log(`▶ ${name}`);
    let s: Setup | null = null;
    try {
      s = await setup(true);
      const c = await runningChat(s);
      await run(process.execPath, [s.cli, 'stop'], s.env, 60_000);
      await run(process.execPath, [s.cli, 'start', '--background'], s.env, 60_000);
      await waitFor(`${OLD.version} online again`, () => onlineWith(s!, OLD.version), 120_000);
      await sleep(60_000);
      const x = await dbCommand(c.cmd);
      const sess = await t.ctx.prisma.agentSession.findUniqueOrThrow({ where: { id: c.chat } });
      const d = `60 s after ${OLD.version} came back: command ${x.status}${x.error ? `:${x.error}` : ''}, chat ${sess.status}, turn ran ${codexTurns(s)}×`;
      results.push(`PASS  ${name}\n      ${d} (recorded only)`);
      log(`  ✓ ${d}`);
    } catch (e) {
      results.push(`FAIL  ${name}\n      ${(e as Error).message}`);
      log(`  ✗ ${(e as Error).message}`);
    } finally {
      if (s) await teardown(s);
    }
  }
} finally {
  await t.close().catch(() => undefined);
  registry.close();
  console.log(`\n${results.join('\n')}`);
  const failed = results.filter((x) => x.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed || !results.length ? 1 : 0;
  setTimeout(() => process.exit(), 500);
}
