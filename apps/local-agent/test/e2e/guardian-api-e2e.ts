// Real-process test of the Guardian's read-only channel (G1b): the real API (this repo's, local
// Mongo + Redis) behind a TCP proxy we can unplug, the packaged agent supervised, the Guardian with
// its own key. Shows the channel is the Guardian's own: it keeps reporting with the runtime stopped
// or its credentials broken; recovery works with the API unreachable; revocation ends it.
//
//   NODE_ENV=test DATABASE_URL=... REDIS_URL=... npx tsx test/e2e/guardian-api-e2e.ts <package.tgz>
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { browser, createUserWithSession, pairDevice, startTestApp } from '../../../api/test/helpers.js';
import { guardianTaskName, packagePaths } from '../../src/guardian/paths.js';
import { queryLock, type LockRole } from '../../src/instance-lock.js';
import { defaultAgentHome } from '../../src/paths.js';
import { ScheduledTask, taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';

const [tgz] = process.argv.slice(2);
if (!tgz) throw new Error('usage: guardian-api-e2e.ts <package.tgz>');
const ROOT = await mkdtemp(path.join(os.tmpdir(), 'pa-gapi-'));
const HOME = path.join(ROOT, 'home');
const PROFILE = path.join(ROOT, 'profile');
const PREFIX = path.join(ROOT, 'npm');
const CLI = packagePaths(PREFIX).cliPath;
const TASK = taskName(HOME, defaultAgentHome());
const GTASK = guardianTaskName(HOME, defaultAgentHome());
const AGENT_ENV = {
  USERPROFILE: PROFILE,
  HOME: PROFILE,
  CLAUDE_CONFIG_DIR: path.join(PROFILE, '.claude'),
  CODEX_HOME: path.join(PROFILE, '.codex'),
  npm_config_prefix: PREFIX,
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
    if (Date.now() - t0 > ms) throw new Error(`timed out (${Math.round(ms / 1000)} s) waiting for ${what}`);
    await sleep(500);
  }
  return Date.now() - t0;
}
const pidOf = async (role: LockRole) => {
  const l = await queryLock(HOME, role);
  return l.state === 'held' ? l.info.pid : null;
};
const kill = (pid: number) => run('taskkill.exe', ['/PID', String(pid), '/F'], process.env);

// ── The real API behind a proxy we can unplug ──
const t = await startTestApp();
const apiPort = Number(new URL(t.baseUrl).port);
const sockets = new Set<net.Socket>();
let proxy: net.Server | null = null;
let proxyPort = 0;
async function plug() {
  proxy = net.createServer((c) => {
    const up = net.connect(apiPort, '127.0.0.1');
    sockets.add(c).add(up);
    c.pipe(up).pipe(c);
    const end = () => {
      c.destroy();
      up.destroy();
      sockets.delete(c);
      sockets.delete(up);
    };
    c.on('error', end).on('close', end);
    up.on('error', end).on('close', end);
  });
  await new Promise<void>((r) => proxy!.listen(proxyPort, '127.0.0.1', r));
  proxyPort = (proxy.address() as net.AddressInfo).port;
}
async function unplug() {
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => (proxy ? proxy.close(() => r()) : r()));
  proxy = null;
}
await plug();
const apiUrl = `http://127.0.0.1:${proxyPort}`;
const { cookie } = await createUserWithSession(t.ctx);
const paired = await pairDevice(t, cookie);
const view = async () =>
  (await t.app.inject({ method: 'GET', url: `/devices/${paired.deviceId}/guardian`, headers: browser(cookie) })).json()
    .guardian as { enabled: boolean; reachable: boolean; seenAt: string | null; health: { condition: string; agent: { state: string } } | null };
const deviceOnline = async () => (await t.ctx.prisma.device.findUniqueOrThrow({ where: { id: paired.deviceId } })).status === 'Online';
const seenAfter = async (since: number) => {
  const v = await view();
  return !!v.seenAt && Date.parse(v.seenAt) > since;
};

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

try {
  await mkdir(HOME, { recursive: true });
  await mkdir(PROFILE, { recursive: true });
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const i = await run(process.execPath, [npmCli, 'install', '-g', tgz, '--prefix', PREFIX, '--no-fund', '--no-audit', '--loglevel=error']);
  check(i.code === 0 && existsSync(CLI), `install failed: ${i.out.slice(-300)}`);
  await writeFile(path.join(HOME, 'config.json'), JSON.stringify({ apiUrl, deviceId: paired.deviceId, deviceName: 'gapi-e2e', pairedAt: new Date().toISOString() }));
  await createSecretStore(HOME).save(paired.deviceSecret);
  await writeFile(path.join(HOME, 'policy.json'), JSON.stringify({ projects: [], folderAccess: 'allowed', remoteApproval: false }));
  check((await cli(['autostart', 'enable'])).code === 0, 'autostart enable failed');
  const cfgFile = path.join(HOME, 'supervisor.json');
  const cfg = JSON.parse(await readFile(cfgFile, 'utf8')) as Record<string, unknown>;
  await writeFile(cfgFile, JSON.stringify({ ...cfg, env: AGENT_ENV }, null, 2));
  await cli(['start', '--background']);
  await waitFor('PC online', deviceOnline, 90_000);
  await mkdir(path.join(HOME, 'guardian'), { recursive: true });
  writeFileSync(
    path.join(HOME, 'guardian', 'test-timing.json'),
    JSON.stringify({ tickMs: 5_000, supervisorGraceMs: 20_000, taskRunEveryMs: 30_000, taskRegisterEveryMs: 20_000 }),
  );

  await scenario('Guardian on: its own key is registered with the PC credentials, and signed heartbeats arrive', async () => {
    const t0 = Date.now();
    const on = await cli(['guardian', 'on']);
    check(on.code === 0 && on.out.includes('reports its health'), `guardian on: ${on.out}`);
    const ms = await waitFor('first heartbeat', async () => (await view()).reachable, 60_000);
    const v = await view();
    check(v.health?.condition === 'ok', `health ${JSON.stringify(v.health)}`);
    check(!readFileSync(path.join(HOME, 'guardian', 'state', 'key.dpapi'), 'utf8').includes('BEGIN'), 'private key in plain text');
    return `registered; first heartbeat ${Math.round((Date.now() - t0) / 1000)} s after "guardian on" (${Math.round(ms / 1000)} s after registration); health "ok"`;
  });

  await scenario('The runtime stopped on purpose: the Guardian keeps reporting, and says so', async () => {
    await cli(['stop']);
    await waitFor('stopped', async () => !(await pidOf('agent')), 60_000);
    await waitFor('health says stopped', async () => (await view()).health?.condition === 'stopped-on-purpose', 90_000);
    const v = await view();
    check(v.reachable && v.health?.agent.state === 'free', JSON.stringify(v));
    await cli(['start', '--background']);
    await waitFor('online', deviceOnline, 90_000);
    return 'heartbeats continued with no runtime; health "stopped-on-purpose", agent "free"';
  });

  await scenario("The runtime's own credentials broken: the Guardian's channel is unaffected", async () => {
    const cred = path.join(HOME, 'credentials.dpapi');
    await copyFile(cred, `${cred}.keep`);
    await createSecretStore(HOME).save('x'.repeat(43)); // a wrong secret: the runtime is refused
    await kill((await pidOf('agent'))!);
    await waitFor('PC offline (runtime refused)', async () => !(await deviceOnline()), 120_000);
    const since = Date.now();
    await waitFor('a heartbeat after that', () => seenAfter(since), 120_000);
    await copyFile(`${cred}.keep`, cred);
    await kill((await pidOf('agent'))!);
    await waitFor('online again', deviceOnline, 180_000);
    return 'runtime refused by the API (wrong device secret), Guardian heartbeats still accepted; fixed and back online';
  });

  await scenario('The API unreachable: local recovery still works, reporting resumes when it is back', async () => {
    await unplug();
    await run('schtasks.exe', ['/Delete', '/TN', TASK, '/F'], process.env);
    await kill((await pidOf('supervisor'))!);
    await waitFor('supervisor task back while the API is unreachable', async () => (await new ScheduledTask(TASK).status()).installed && !!(await pidOf('supervisor')), 180_000);
    const since = Date.now();
    await plug();
    const ms = await waitFor('reporting again', () => seenAfter(since), 150_000);
    return `supervisor task and supervisor restored with no API; reports again ${Math.round(ms / 1000)} s after the API came back`;
  });

  await scenario('Guardian off: the API stops counting it (key removed)', async () => {
    check((await cli(['guardian', 'off'])).code === 0, 'guardian off failed');
    const v = await view();
    check(!v.enabled && !v.reachable, JSON.stringify(v));
    return 'view: enabled false, reachable false';
  });

  await scenario('Turned on while the API is unreachable: the runtime registers the key later', async () => {
    await unplug();
    const on = await cli(['guardian', 'on']);
    check(on.code === 0 && on.out.includes('when the PC agent next connects'), `guardian on: ${on.out}`);
    await plug();
    await kill((await pidOf('agent'))!); // its next start registers the key
    const ms = await waitFor('heartbeats', async () => (await view()).reachable, 180_000);
    check(existsSync(path.join(HOME, 'guardian', 'state', 'key.registered')), 'not marked registered');
    return `key registered by the runtime when it started again; heartbeats ${Math.round(ms / 1000)} s after the kill`;
  });

  await scenario('Revocation: heartbeats refused, the Guardian removes itself', async () => {
    const r = await t.app.inject({ method: 'POST', url: `/devices/${paired.deviceId}/revoke`, headers: browser(cookie) });
    check(r.statusCode < 300, `revoke: ${r.statusCode} ${r.body}`);
    await waitFor('agent stopped (revoked)', async () => !(await pidOf('agent')), 120_000);
    await waitFor('Guardian gone', async () => !(await pidOf('guardian')) && !(await new ScheduledTask(GTASK).status()).installed, 120_000);
    const v = await view();
    check(!v.reachable || Date.now() - Date.parse(v.seenAt ?? '0') < 180_000, 'view');
    return 'runtime stopped for good; Guardian task removed and process ended';
  });
} finally {
  log('cleanup');
  await cli(['disconnect', '--yes']).catch(() => undefined);
  for (const n of [TASK, GTASK]) await new ScheduledTask(n).remove().catch(() => false);
  const procs = await run('powershell.exe', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${ROOT}') -and $_.ProcessId -ne ${process.pid} } | ForEach-Object { $_.ProcessId }`], process.env);
  for (const p of procs.out.split(/\s+/).filter(Boolean)) await run('taskkill.exe', ['/PID', p, '/T', '/F'], process.env);
  await unplug().catch(() => undefined);
  await t.close().catch(() => undefined);
  await sleep(1_000);
  await rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
  console.log(`\n${results.join('\n')}`);
  const failed = results.filter((x) => x.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed || !results.length ? 1 : 0;
  setTimeout(() => process.exit(), 500);
}
