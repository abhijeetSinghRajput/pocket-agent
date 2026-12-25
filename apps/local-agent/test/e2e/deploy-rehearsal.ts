// Rehearses scripts/deploy-live.ps1 + recover-live.ps1 on an isolated copy of the live setup: the
// published 3.15.7 (the version running on this PC) in its own npm prefix, state folder, profile,
// fake backend and Run entry name. Never touches the live install, its task, Run entry or state.
//
//   npx tsx test/e2e/deploy-rehearsal.ts <new.tgz> <broken.tgz>
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createEvent } from '@pocket-agent/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import { defaultAgentHome } from '../../src/paths.js';
import { taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';

const [newTgz, brokenTgz] = process.argv.slice(2);
if (!newTgz || !brokenTgz) throw new Error('usage: deploy-rehearsal.ts <new.tgz> <broken.tgz>');
const SCRIPTS = path.join(import.meta.dirname, '..', '..', 'scripts');
const REAL_HOME = defaultAgentHome();
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_NAME = 'PocketAgent-rehearsal';
const NET_PREFIX = 'Pocket Agent rehearsal recovery';
const OLD = process.env['PA_OLD_VERSION'] ?? '3.15.9';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env, timeoutMs = 600_000) {
  return new Promise<{ code: number; out: string }>((resolve) =>
    execFile(cmd, args, { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 64 << 20 }, (e, so, se) =>
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${so}${se}` }),
    ),
  );
}
const check = (c: unknown, m: string): void => {
  if (!c) throw new Error(m);
};

// ── Fake backend (shared by all setups) ──
const DEVICE = randomUUID();
const SECRET = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '').slice(0, 11);
const conns: Array<{ at: number; version?: string; ws: WebSocket }> = [];
let server: Server;
{
  const wss = new WebSocketServer({ noServer: true });
  server = createServer((req, res) => res.writeHead(req.url?.startsWith('/health') ? 200 : 404).end('{}'));
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => undefined);
    if (!String(req.headers.authorization).includes(SECRET))
      return void socket.end('HTTP/1.1 401 X\r\ncontent-length: 2\r\n\r\n{}');
    wss.handleUpgrade(req, socket, head, (ws) => {
      const c: { at: number; version?: string; ws: WebSocket } = { at: Date.now(), ws };
      conns.push(c);
      ws.on('message', (d) => {
        const f = JSON.parse(d.toString()) as {
          eventType: string;
          eventId?: string;
          payload: { agentVersion?: string };
        };
        if (f.eventType === 'device.connected') c.version = f.payload.agentVersion;
        if (f.eventId) ws.send(JSON.stringify(createEvent('ack', { ackEventId: f.eventId })));
      });
      const p = setInterval(() => ws.ping(), 5_000);
      ws.on('close', () => clearInterval(p));
      ws.send(JSON.stringify(createEvent('server.features', { features: [] })));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
}
const port = (server.address() as { port: number }).port;
const liveVersion = () => conns.filter((c) => c.ws.readyState === 1).at(-1)?.version ?? null;

interface Setup {
  root: string;
  home: string;
  prefix: string;
  cli: string;
  env: NodeJS.ProcessEnv;
  task: string;
}

/** A copy of this PC as it is today: 3.15.7, Run entry on, agent online. */
async function oldSetup(): Promise<Setup> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pa-rehearse-'));
  const home = path.join(root, 'home');
  const profile = path.join(root, 'profile');
  const prefix = path.join(root, 'npm');
  await mkdir(home, { recursive: true });
  await mkdir(profile, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    POCKET_AGENT_HOME: home,
    USERPROFILE: profile,
    HOME: profile,
    CLAUDE_CONFIG_DIR: path.join(profile, '.claude'),
    CODEX_HOME: path.join(profile, '.codex'),
    npm_config_prefix: prefix,
  };
  for (const k of ['POCKET_AGENT_MANAGED_SESSION', 'POCKET_AGENT_RUNTIME_PID', 'POCKET_AGENT_SHELL_OWNER'])
    delete env[k];
  const task = taskName(home, REAL_HOME);
  check(task !== 'Pocket Agent', 'would use the real task name');
  const i = await run(
    process.execPath,
    [
      npmCli,
      'install',
      '-g',
      `@mrcodium/pocket-agent@${OLD}`,
      '--prefix',
      prefix,
      '--no-fund',
      '--no-audit',
      '--loglevel=error',
    ],
    env,
  );
  const cli = path.join(prefix, 'node_modules', '@mrcodium', 'pocket-agent', 'dist', 'cli.js');
  check(i.code === 0 && existsSync(cli), `npm install 3.15.7 failed: ${i.out.slice(-400)}`);
  // This PC's shims are in another format than this npm writes, and npm refuses to replace them
  // once their package is gone (EEXIST: the first live deploy, 25 Dec 2026). Rehearse with them.
  const liveBin = path.join(process.env['APPDATA']!, 'npm');
  for (const n of ['pocket-agent', 'pocket-agent.cmd', 'pocket-agent.ps1'])
    if (existsSync(path.join(liveBin, n))) await copyFile(path.join(liveBin, n), path.join(prefix, n));
  await writeFile(
    path.join(home, 'config.json'),
    JSON.stringify({
      apiUrl: `http://127.0.0.1:${port}`,
      deviceId: DEVICE,
      deviceName: 'rehearsal',
      pairedAt: new Date().toISOString(),
    }),
  );
  await createSecretStore(home).save(SECRET);
  await writeFile(path.join(home, 'policy.json'), JSON.stringify({ projects: [], folderAccess: 'allowed' }));
  // The new supervisor must give the agent the isolated profile (kept by `autostart enable`).
  await writeFile(
    path.join(home, 'supervisor.json'),
    JSON.stringify({
      version: '0',
      nodePath: process.execPath,
      cliPath: cli,
      env: {
        USERPROFILE: profile,
        HOME: profile,
        CLAUDE_CONFIG_DIR: env['CLAUDE_CONFIG_DIR'],
        CODEX_HOME: env['CODEX_HOME'],
        npm_config_prefix: prefix,
      },
    }),
  );
  const conhost = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'conhost.exe');
  await run('reg.exe', [
    'add',
    RUN_KEY,
    '/v',
    RUN_NAME,
    '/t',
    'REG_SZ',
    '/d',
    `"${conhost}" --headless "${process.execPath}" "${cli}" start --background`,
    '/f',
  ]);
  const t0 = Date.now();
  await run(process.execPath, [cli, 'start', '--background'], env);
  await waitFor(
    `${OLD} online`,
    () => conns.some((c) => c.at >= t0 && c.version === OLD && c.ws.readyState === 1),
    90_000,
  );
  return { root, home, prefix, cli, env, task };
}

async function waitFor(what: string, cond: () => boolean | Promise<boolean>, ms: number): Promise<number> {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
  return Date.now() - t0;
}

/** Starts deploy-live.ps1 the way it would run for real: created by WMI, outside this process tree. */
async function launchDeploy(s: Setup, tgz: string): Promise<number> {
  const vars = ['USERPROFILE', 'HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']
    .map((k) => `set "${k}=${s.env[k]}"`)
    .join('&& ');
  const ps = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${path.join(SCRIPTS, 'deploy-live.ps1')}" -Tgz "${tgz}" -AgentHome "${s.home}" -Prefix "${s.prefix}" -RunName ${RUN_NAME} -NetTask "${NET_PREFIX}" -NetMinutes 30`;
  const cmdline = `cmd.exe /c "${vars}&& ${ps}"`;
  const r = await run('powershell.exe', [
    '-NoProfile',
    '-Command',
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdline.replace(/'/g, "''")}' }; "$($r.ReturnValue) $($r.ProcessId)"`,
  ]);
  const [rv, pid] = r.out.trim().split(/\s+/);
  check(rv === '0', `WMI create failed: ${r.out}`);
  return Number(pid);
}
const deployLog = (s: Setup) =>
  existsSync(path.join(s.home, 'deploy.log')) ? readFileSync(path.join(s.home, 'deploy.log'), 'utf8') : '';
const regValue = async () => (await run('reg.exe', ['query', RUN_KEY, '/v', RUN_NAME])).code === 0;
const taskExists = async (name: string) => (await run('schtasks.exe', ['/Query', '/TN', name])).code === 0;

async function teardown(s: Setup): Promise<void> {
  for (const n of [s.task, NET_PREFIX]) await run('schtasks.exe', ['/Delete', '/TN', n, '/F']);
  await run('reg.exe', ['delete', RUN_KEY, '/v', RUN_NAME, '/f']);
  const procs = await run('powershell.exe', [
    '-NoProfile',
    '-Command',
    `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${s.root}') } | ForEach-Object { $_.ProcessId }`,
  ]);
  for (const pid of procs.out.split(/\s+/).filter(Boolean))
    await run('taskkill.exe', ['/PID', pid, '/T', '/F']);
  await sleep(1_000);
  await rm(s.root, { recursive: true, force: true }).catch(() => undefined);
}

const results: string[] = [];
async function scenario(name: string, fn: (s: Setup) => Promise<string>) {
  log(`▶ ${name}`);
  let s: Setup | null = null;
  try {
    s = await oldSetup();
    const d = await fn(s);
    results.push(`PASS  ${name}\n      ${d}`);
    log(`  ✓ ${d}`);
  } catch (e) {
    results.push(
      `FAIL  ${name}\n      ${(e as Error).message}${s ? `\n      log: ${deployLog(s).split('\n').slice(-6).join(' | ')}` : ''}`,
    );
    log(`  ✗ ${(e as Error).message}`);
  } finally {
    if (s) await teardown(s);
  }
}

try {
  await scenario('Deploy 3.16.0 over the live-like previous version from outside any chat', async (s) => {
    const t0 = Date.now();
    await launchDeploy(s, newTgz);
    await waitFor(
      'deploy done',
      () => deployLog(s).includes('done') || deployLog(s).includes('RESTORE'),
      600_000,
    );
    check(deployLog(s).includes('ONLINE with 3.16.0'), `deploy log: ${deployLog(s).slice(-600)}`);
    check(liveVersion() === '3.16.0', `backend sees ${liveVersion()}`);
    check(await taskExists(s.task), 'supervisor task missing');
    check(!(await regValue()), 'old Run entry still there');
    check(!(await taskExists(NET_PREFIX)), 'recovery task left behind');
    check(existsSync(`${path.dirname(path.dirname(s.cli))}.previous`), 'previous install not kept');
    return `3.15.7 → 3.16.0 online in ${Math.round((Date.now() - t0) / 1000)} s; supervised; Run entry replaced; recovery tasks removed; 3.15.7 kept aside`;
  });

  await scenario('Broken package: deploy puts the previous version back by itself', async (s) => {
    await launchDeploy(s, brokenTgz);
    await waitFor(
      'deploy done',
      () => deployLog(s).includes('safety net removed') || deployLog(s).includes('safety net kept'),
      600_000,
    );
    await waitFor('3.15.7 online again', () => liveVersion() === OLD, 90_000);
    const v = (await run(process.execPath, [s.cli, '--version'], s.env)).out.trim();
    check(v === OLD, `installed ${v}`);
    check(await regValue(), 'Run entry not restored');
    check(!(await taskExists(s.task)), 'supervisor task left installed');
    check(!(await taskExists(NET_PREFIX)), 'safety net left behind after a good restore');
    return `restored: 3.15.7 installed and online, Run entry back, no supervisor task`;
  });

  await scenario('Deploy killed half-way: the recovery step brings the previous version back', async (s) => {
    const pid = await launchDeploy(s, newTgz);
    // Kill it right after the live install was moved aside (the worst moment).
    await waitFor('install moved aside', () => deployLog(s).includes('moved aside'), 300_000);
    await run('taskkill.exe', ['/PID', String(pid), '/T', '/F']);
    check(await taskExists(NET_PREFIX), 'recovery task was not scheduled');
    // What the scheduled recovery task runs (here at once, with the isolated profile).
    const vars = ['USERPROFILE', 'HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'];
    const env = { ...process.env, ...Object.fromEntries(vars.map((k) => [k, s.env[k]])) };
    await sleep(3_000);
    await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(SCRIPTS, 'recover-live.ps1'),
        '-AgentHome',
        s.home,
        '-Prefix',
        s.prefix,
        '-RunName',
        RUN_NAME,
      ],
      env,
    );
    const ms = await waitFor(
      'online again',
      () => conns.some((c) => c.ws.readyState === 1 && !!c.version),
      120_000,
    );
    const v = (await run(process.execPath, [s.cli, '--version'], s.env)).out.trim();
    check(v === OLD || v === '3.16.0', `installed "${v}"`);
    check(await regValue(), 'Run entry not restored');
    return `deploy killed after moving the install aside; recovery restored ${v} and it came online in ${Math.round(ms / 1000)} s`;
  });
} finally {
  server.close();
  for (const c of conns) c.ws.terminate();
  console.log(`\n${results.join('\n')}`);
  process.exitCode = results.some((r) => r.startsWith('FAIL')) ? 1 : 0;
  setTimeout(() => process.exit(), 1_000);
}
