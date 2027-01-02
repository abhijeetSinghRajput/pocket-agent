// A new user's first install, end to end, on a clean Windows runner: the package installed with npm
// into its own prefix, `pocket-agent connect <code>` against the real API (this repo's, on local
// Mongo + Redis), start at sign-in (supervision), automatic recovery offered by connect and accepted
// by `--yes` (the Node Guardian, never the native one), a first chat from the app, a remote
// approval, `pocket-agent uninstall` (the device stays on the account), then a second fresh install
// with `--no-guardian` (Skip: no Guardian) removed with `uninstall --revoke` (device revoked).
// Nothing of the machine's own install is touched: own prefix, home, profile, task names.
//
//   DATABASE_URL=... REDIS_URL=... npx tsx test/e2e/fresh-install-e2e.ts <package.tgz>
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isWithinFolder } from '@pocket-agent/protocol';
import { browser, createUserWithSession, startTestApp } from '../../../api/test/helpers.js';
import { guardianTaskName } from '../../src/guardian/paths.js';
import { queryLock } from '../../src/instance-lock.js';
import { defaultAgentHome } from '../../src/paths.js';
import { ScheduledTask, taskName } from '../../src/scheduled-task.js';
import { listHosts } from '../../src/session-host/client.js';
import { cleanupIsolation, describeCleanup } from './cleanup.js';
import { describeTiming } from './timing.js';

const [tgz] = process.argv.slice(2);
if (!tgz) throw new Error('usage: fresh-install-e2e.ts <package.tgz>');
const ROOT = await mkdtemp(path.join(os.tmpdir(), 'pa-fresh-'));
const HOME = path.join(ROOT, 'home');
const PROFILE = path.join(ROOT, 'profile');
const PREFIX = path.join(ROOT, 'npm');
const PROJECT = path.join(ROOT, 'project');
const CLI = path.join(PREFIX, 'node_modules', '@mrcodium', 'pocket-agent', 'dist', 'cli.js');
const TASK = taskName(HOME, defaultAgentHome());
const GTASK = guardianTaskName(HOME, defaultAgentHome());
const AGENT_ENV = {
  USERPROFILE: PROFILE,
  HOME: PROFILE,
  CLAUDE_CONFIG_DIR: path.join(PROFILE, '.claude'),
  CODEX_HOME: path.join(PROFILE, '.codex'),
  npm_config_prefix: PREFIX,
  POCKET_AGENT_CLAUDE_PATH: path.join(import.meta.dirname, '..', 'fixtures', 'fake-claude.mjs'),
  FAKE_CLAUDE_LOG: path.join(ROOT, 'claude'),
};
const ENV: NodeJS.ProcessEnv = { ...process.env, POCKET_AGENT_HOME: HOME, ...AGENT_ENV };
for (const k of ['POCKET_AGENT_MANAGED_SESSION', 'POCKET_AGENT_RUNTIME_PID', 'POCKET_AGENT_SHELL_OWNER', 'NODE_ENV'])
  delete ENV[k];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
const run = (cmd: string, args: string[], env: NodeJS.ProcessEnv = ENV, timeoutMs = 600_000) =>
  new Promise<{ code: number; out: string }>((resolve) =>
    execFile(cmd, args, { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 64 << 20 }, (e, so, se) =>
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${so}${se}` }),
    ),
  );
const cli = (args: string[]) => run(process.execPath, [CLI, ...args]);
function check(c: unknown, m: string): asserts c {
  if (!c) throw new Error(m);
}
async function waitFor(what: string, cond: () => boolean | Promise<boolean>, ms: number) {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(300);
  }
  return Date.now() - t0;
}
const turns = () =>
  readdirSync(ROOT)
    .filter((n) => n.startsWith('claude.'))
    .flatMap((n) =>
      readFileSync(path.join(ROOT, n), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    );
const ranTimes = (tag: string) =>
  turns().filter((e) => typeof e['turn'] === 'string' && (e['turn'] as string).includes(`[${tag}]`)).length;
const json = (s: string) => JSON.parse(s.slice(s.indexOf('{'))) as Record<string, unknown>;

// ── The real API and an app user ──
const t = await startTestApp();
const { cookie } = await createUserWithSession(t.ctx);
const inject = (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) =>
  t.app.inject({ method, url, headers: browser(cookie), ...(payload ? { payload } : {}) });
type Cmd = { id: string; status: string; error: string | null; sessionId: string | null };
const dbCommand = (id: string) => t.ctx.prisma.command.findUniqueOrThrow({ where: { id } });
async function finalStatus(id: string, ms = 120_000) {
  await waitFor(`command ${id} to end`, async () => ['Completed', 'Failed', 'Expired'].includes((await dbCommand(id)).status), ms);
  const c = await dbCommand(id);
  return `${c.status}${c.error ? `:${c.error}` : ''}`;
}

const results: string[] = [];
async function scenario(name: string, fn: () => Promise<string>) {
  log(`▶ ${name}`);
  try {
    const d = await fn();
    results.push(`PASS  ${name}\n      ${d}`);
    log(`  ✓ ${d}`);
  } catch (e) {
    results.push(`FAIL  ${name}\n      ${(e as Error).message}`);
    log(`  ✗ ${(e as Error).message}`);
  }
}

let deviceId = '';
let firstDeviceId = '';
let chat = '';
let connectOut = '';
async function installPackage() {
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const i = await run(process.execPath, [npmCli, 'install', '-g', tgz, '--prefix', PREFIX, '--no-fund', '--no-audit', '--loglevel=error']);
  check(i.code === 0 && existsSync(CLI), `install failed: ${i.out.slice(-400)}`);
  const v = (await cli(['--version'])).out.trim();
  const want = (JSON.parse(readFileSync(path.join(PREFIX, 'node_modules', '@mrcodium', 'pocket-agent', 'package.json'), 'utf8')) as { version: string }).version;
  check(v === want, `--version ${v}, package.json ${want}`);
  return `installed ${v}`;
}
/** A pairing code from the app, then `pocket-agent connect` with the given extra flags. */
async function connect(extra: string[]) {
  const codeRes = await inject('POST', '/devices/pairing-codes');
  const { code } = codeRes.json() as { code: string };
  check(code, `no pairing code: HTTP ${codeRes.statusCode}`);
  const c = await cli(['connect', code, '--api', t.baseUrl, '--name', 'fresh-install-e2e', '--workspace', PROJECT, '--approvals', '--no-hooks', '--yes', ...extra]);
  log(`connect: ${c.out.trim().split(/\r?\n/).slice(-16).join(' | ')}`);
  check(c.code === 0, `connect exited ${c.code}: ${c.out.slice(-600)}`);
  const conf = JSON.parse(await readFile(path.join(HOME, 'config.json'), 'utf8')) as { deviceId: string; apiUrl: string };
  check(conf.apiUrl === t.baseUrl && conf.deviceId, `config ${JSON.stringify(conf)}`);
  return { out: c.out, deviceId: conf.deviceId };
}
const readIntentFile = () => {
  try {
    return JSON.parse(readFileSync(path.join(HOME, 'intent.json'), 'utf8')) as { guardian?: string };
  } catch {
    return {};
  }
};
const deviceRow = () => t.ctx.prisma.device.findUniqueOrThrow({ where: { id: deviceId } });
try {
  await mkdir(HOME, { recursive: true });
  await mkdir(PROFILE, { recursive: true });
  await mkdir(PROJECT, { recursive: true });
  log(`root ${ROOT}`);
  log(describeTiming());

  await scenario('npm install -g of the package into an empty prefix', installPackage);

  await scenario('pocket-agent connect <code> --yes: paired, online, supervised (start at sign-in)', async () => {
    const c = await connect([]);
    connectOut = c.out;
    deviceId = firstDeviceId = c.deviceId;
    // The test's Claude stand-in for the supervised agent (what a user's real Claude Code is).
    const cfgFile = path.join(HOME, 'supervisor.json');
    check(existsSync(cfgFile), 'no supervisor.json: start at sign-in was not set up');
    const cfg = JSON.parse(await readFile(cfgFile, 'utf8')) as Record<string, unknown>;
    await writeFile(cfgFile, JSON.stringify({ ...cfg, env: AGENT_ENV }, null, 2));
    check((await cli(['restart'])).code === 0, 'restart failed');
    await waitFor('PC online in the API', async () => (await deviceRow()).status === 'Online', 120_000);
    await waitFor(
      'online and supervised',
      async () => {
        const s = json((await cli(['status', '--json'])).out);
        return s['online'] === true && s['supervised'] === true;
      },
      150_000,
    );
    check(await new ScheduledTask(TASK).status().then((x) => x.installed), `task "${TASK}" missing`);
    return `device ${deviceId.slice(0, 8)}…, online, supervised (task "${TASK}")`;
  });

  await scenario('connect turned on automatic recovery (recommended): the Node Guardian, reporting to the API', async () => {
    check(/Automatic recovery\s+on \(the Guardian\)/.test(connectOut), `connect said: ${connectOut.trim().slice(-500)}`);
    check(!/Go /.test(connectOut), `connect mentions Go: ${connectOut.trim().slice(-300)}`);
    let st: Record<string, unknown> = {};
    await waitFor(
      'the Guardian running',
      async () => {
        st = json((await cli(['guardian', 'status'])).out);
        return !!(st['running'] as { pid?: number } | undefined)?.pid;
      },
      120_000,
    );
    const task = st['task'] as { installed: boolean; command?: string };
    check(st['intent'] === 'on' && task.installed, `status ${JSON.stringify(st).slice(0, 300)}`);
    check(/guardian\.js/.test(task.command ?? '') && !/guardian\.exe/i.test(task.command ?? ''), `task runs ${task.command}`);
    const cfg = JSON.parse(await readFile(path.join(HOME, 'guardian', 'guardian.json'), 'utf8')) as { impl?: string };
    check((cfg.impl ?? 'node') === 'node', `guardian.json impl ${cfg.impl}`);
    await waitFor('the Guardian key at the API', async () => !!(await deviceRow()).guardianKeyAt, 60_000);
    await waitFor('a health report at the API', async () => !!(await deviceRow()).guardianSeenAt, 120_000);
    return `connect --yes turned it on: Node Guardian ${(st['running'] as { version?: string }).version ?? '?'} (task "${GTASK}" runs guardian.js), key registered, health reported`;
  });

  await scenario('A first chat from the app runs once and completes', async () => {
    // As the app: the PC reports where chats may start (the allowed folders, or its drives and home
    // when all folders are allowed); the chat starts in the test folder, under one of them.
    let reported: Array<{ path?: string }> = [];
    try {
      await waitFor(
        'a project covering the test folder at the API',
        async () => {
          reported = ((await deviceRow()).projects ?? []) as Array<{ path?: string }>;
          return reported.some((p) => typeof p.path === 'string' && isWithinFolder(PROJECT, p.path));
        },
        60_000,
      );
    } catch (e) {
      throw new Error(`${(e as Error).message}; the PC reported ${JSON.stringify(reported).slice(0, 300)}`, { cause: e });
    }
    const start = await inject('POST', `/devices/${deviceId}/sessions`, { projectPath: PROJECT, text: '[f1] hello', idempotencyKey: randomUUID() });
    check(start.statusCode === 201, `start: HTTP ${start.statusCode} ${start.body}`);
    const cmd = (start.json() as { command: Cmd }).command;
    const st = await finalStatus(cmd.id);
    check(st === 'Completed', `first turn ended ${st}`);
    chat = (await dbCommand(cmd.id)).sessionId!;
    check(chat, 'no chat linked');
    await sleep(2_000);
    check(ranTimes('f1') === 1, `[f1] ran ${ranTimes('f1')}×`);
    return `chat ${chat.slice(0, 8)}…, ran once, Completed`;
  });

  await scenario('A remote approval: asked on the phone, allowed, applied once', async () => {
    const send = await inject('POST', `/sessions/${chat}/instructions`, { text: '[f2] APPROVE please', idempotencyKey: randomUUID() });
    check(send.statusCode === 201, `send: HTTP ${send.statusCode} ${send.body}`);
    const cmd = (send.json() as { command: Cmd }).command;
    let approvalId = '';
    await waitFor(
      'the approval on the phone',
      async () => {
        const list = (await inject('GET', '/approvals')).json() as { approvals: Array<{ id: string; status: string }> };
        approvalId = list.approvals.find((a) => a.status === 'Pending')?.id ?? '';
        return !!approvalId;
      },
      60_000,
    );
    const d = await inject('POST', `/approvals/${approvalId}/decision`, { decision: 'allow' });
    check(d.statusCode === 200, `decision: HTTP ${d.statusCode} ${d.body}`);
    const st = await finalStatus(cmd.id);
    check(st === 'Completed', `the turn ended ${st}`);
    await waitFor('approval Approved', async () => (await t.ctx.prisma.approval.findUniqueOrThrow({ where: { id: approvalId } })).status === 'Approved', 60_000);
    await sleep(2_000);
    const decisions = turns().filter((e) => typeof e['decision'] === 'string');
    check(decisions.length === 1 && decisions[0]!['decision'] === 'allow', `decisions ${JSON.stringify(decisions)}`);
    check(ranTimes('f2') === 1, `[f2] ran ${ranTimes('f2')}×`);
    return 'approval Approved, the tool got "allow" once, the turn ran once and completed';
  });

  // uninstall --yes removes everything on the PC and never revokes: the device stays on the account.
  await scenario('pocket-agent uninstall --yes: tasks, home and program gone, the PC offline and NOT revoked', async () => {
    const u = await cli(['uninstall', '--yes']);
    check(u.code === 0, `uninstall exited ${u.code}: ${u.out.slice(-400)}`);
    await sleep(3_000);
    check(!(await new ScheduledTask(TASK).status()).installed, `task "${TASK}" still there`);
    check(!(await new ScheduledTask(GTASK).status()).installed, `task "${GTASK}" still there`);
    check(!existsSync(HOME), 'home still there');
    check(!existsSync(CLI), 'program still there');
    check(/Remove this PC under Devices in the app/.test(u.out), `uninstall said: ${u.out.trim().slice(-200)}`);
    await waitFor('the PC offline at the API', async () => (await deviceRow()).status === 'Offline', 90_000);
    const d = await deviceRow();
    check(!d.revokedAt && d.status === 'Offline', `device revoked ${d.revokedAt?.toISOString()} status ${d.status}`);
    return 'both tasks removed, home and program removed, the PC offline and still on the account (not revoked)';
  });

  await scenario('A second fresh install with --no-guardian (Skip): connected, no Guardian, the choice recorded', async () => {
    await installPackage();
    const c = await connect(['--no-guardian']);
    deviceId = c.deviceId;
    check(deviceId !== firstDeviceId, 'the second install reused the first device');
    check(/Automatic recovery\s+skipped/.test(c.out), `connect said: ${c.out.trim().slice(-400)}`);
    await waitFor('PC online in the API', async () => (await deviceRow()).status === 'Online', 120_000);
    await waitFor(
      'online and supervised',
      async () => {
        const s = json((await cli(['status', '--json'])).out);
        return s['online'] === true && s['supervised'] === true;
      },
      150_000,
    );
    // Give a Guardian (if one had been set up) time to appear: none may.
    await sleep(70_000);
    check(!(await new ScheduledTask(GTASK).status()).installed, `task "${GTASK}" exists after Skip`);
    check(readIntentFile().guardian === 'off', `intent ${JSON.stringify(readIntentFile())}`);
    check((await queryLock(HOME, 'guardian')).state === 'free', 'a Guardian is running after Skip');
    const d = await deviceRow();
    check(!d.guardianKeyAt && !d.guardianSeenAt, `Guardian key ${d.guardianKeyAt?.toISOString()} seen ${d.guardianSeenAt?.toISOString()}`);
    return `device ${deviceId.slice(0, 8)}…, online, supervised; no Guardian task, intent off, no key at the API`;
  });

  await scenario('pocket-agent uninstall --yes --revoke: removed from the PC and the account (revoked)', async () => {
    const u = await cli(['uninstall', '--yes', '--revoke']);
    check(u.code === 0, `uninstall exited ${u.code}: ${u.out.slice(-400)}`);
    check(/Account\s+this PC removed/.test(u.out) && /no longer on your account/.test(u.out), `uninstall said: ${u.out.trim().slice(-300)}`);
    await sleep(3_000);
    check(!(await new ScheduledTask(TASK).status()).installed, `task "${TASK}" still there`);
    check(!existsSync(HOME), 'home still there');
    check(!existsSync(CLI), 'program still there');
    const d = await deviceRow();
    check(!!d.revokedAt && d.status === 'Revoked', `device not revoked: status ${d.status}`);
    const first = await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: firstDeviceId } });
    check(!first.revokedAt, 'the first device was revoked too');
    return 'tasks, home and program removed; this device revoked (the first one untouched)';
  });
} finally {
  log('cleanup');
  if (existsSync(CLI)) await cli(['uninstall', '--yes']).catch(() => undefined);
  for (const name of [TASK, GTASK]) await new ScheduledTask(name).remove().catch(() => false);
  if (existsSync(HOME)) for (const h of listHosts(HOME)) await run('taskkill.exe', ['/PID', String(h.pid), '/T', '/F'], process.env);
  if (existsSync(HOME)) {
    for (const role of ['agent', 'guardian', 'supervisor'] as const) {
      const l = await queryLock(HOME, role).catch(() => null);
      if (l?.state === 'held') await run('taskkill.exe', ['/PID', String(l.info.pid), '/T', '/F'], process.env);
    }
  }
  log(describeCleanup(await cleanupIsolation(ROOT, [TASK, GTASK])));
  await t.close().catch(() => undefined);
  await sleep(1_000);
  await rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
  console.log(`\n${results.join('\n')}`);
  const failed = results.filter((x) => x.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed || !results.length ? 1 : 0;
  setTimeout(() => process.exit(), 500);
}
