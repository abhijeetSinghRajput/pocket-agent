// Rehearses scripts/deploy-live.ps1 -ViaUpdate (+ recover-live.ps1) on an isolated copy of this PC
// as it is now: the supervised 3.16.0 (the exact package it runs), this PC's npm shims, a fake
// backend. Never touches the live install, its task, Run entry or state folder.
//
//   npx tsx test/e2e/deploy-rehearsal-supervised.ts <old.tgz> <new.tgz> <broken.tgz> <newVersion>
//   E2E_TIMING=fast|real (default fast): the length of the deliberate waits, see timing.ts.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createEvent } from '@pocket-agent/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import { queryLock } from '../../src/instance-lock.js';
import { defaultAgentHome } from '../../src/paths.js';
import { taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';
import { guardianTaskName } from '../../src/guardian/paths.js';
import { cleanupIsolation, describeCleanup } from './cleanup.js';
import { describeTiming, T } from './timing.js';

const [oldTgz = '', newTgz = '', brokenTgz = '', NEW = ''] = process.argv.slice(2);
if (!oldTgz || !newTgz || !brokenTgz || !NEW)
  throw new Error('usage: <old.tgz> <new.tgz> <broken.tgz> <newVersion>');
const SCRIPTS = path.join(import.meta.dirname, '..', '..', 'scripts');
/** The deploy's safety-net task, one per setup (like the supervisor's: a hash of the state folder). */
const netTaskName = (home: string) =>
  `Pocket Agent rehearsal recovery ${createHash('sha256').update(path.resolve(home).toLowerCase()).digest('hex').slice(0, 8)}`;
const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env, timeoutMs = 900_000) {
  return new Promise<{ code: number; out: string }>((resolve) =>
    execFile(cmd, args, { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 64 << 20 }, (e, so, se) =>
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${so}${se}` }),
    ),
  );
}
function check(c: unknown, m: string): asserts c {
  if (!c) throw new Error(m);
}
async function waitFor(what: string, cond: () => boolean | Promise<boolean>, ms: number) {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(500);
  }
  return Date.now() - t0;
}

// ── Fake backend ──
const DEVICE = randomUUID();
const SECRET = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '').slice(0, 11);
const conns: Array<{ version?: string; ws: WebSocket }> = [];
let server: Server;
{
  const wss = new WebSocketServer({ noServer: true });
  server = createServer((req, res) => res.writeHead(req.url?.startsWith('/health') ? 200 : 404).end('{}'));
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => undefined);
    if (!String(req.headers.authorization).includes(SECRET)) return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const c: { version?: string; ws: WebSocket } = { ws };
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
  net: string;
  oldVersion: string;
}

async function setup(): Promise<Setup> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pa-rehearse-sup-'));
  const home = path.join(root, 'home');
  const profile = path.join(root, 'profile');
  const prefix = path.join(root, 'npm');
  await mkdir(home, { recursive: true });
  await mkdir(profile, { recursive: true });
  const isolated = {
    USERPROFILE: profile,
    HOME: profile,
    CLAUDE_CONFIG_DIR: path.join(profile, '.claude'),
    CODEX_HOME: path.join(profile, '.codex'),
    npm_config_prefix: prefix,
  };
  const env: NodeJS.ProcessEnv = { ...process.env, POCKET_AGENT_HOME: home, ...isolated };
  for (const k of ['POCKET_AGENT_MANAGED_SESSION', 'POCKET_AGENT_RUNTIME_PID', 'POCKET_AGENT_SHELL_OWNER'])
    delete env[k];
  const task = taskName(home, defaultAgentHome());
  check(task !== 'Pocket Agent', 'would use the real task');
  const net = netTaskName(home);
  log(`root ${root}`);
  const i = await run(
    process.execPath,
    [npmCli, 'install', '-g', oldTgz, '--prefix', prefix, '--no-fund', '--no-audit', '--loglevel=error'],
    env,
  );
  const cli = path.join(prefix, 'node_modules', '@mrcodium', 'pocket-agent', 'dist', 'cli.js');
  check(i.code === 0 && existsSync(cli), `install failed: ${i.out.slice(-300)}`);
  // This PC's shims (another format than this npm writes).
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
  check(
    (await run(process.execPath, [cli, 'autostart', 'enable'], env)).code === 0,
    'autostart enable failed',
  );
  const cfgFile = path.join(home, 'supervisor.json');
  const cfg = JSON.parse(await readFile(cfgFile, 'utf8')) as Record<string, unknown>;
  await writeFile(cfgFile, JSON.stringify({ ...cfg, env: isolated }, null, 2));
  await run(process.execPath, [cli, 'start', '--background'], env);
  const oldVersion = (await run(process.execPath, [cli, '--version'], env)).out.trim();
  await waitFor(`${oldVersion} online`, () => liveVersion() === oldVersion, 90_000);
  return { root, home, prefix, cli, env, task, net, oldVersion };
}

/** deploy-live.ps1 -ViaUpdate, created by WMI (outside this process tree), with the isolated profile. */
async function launchDeploy(s: Setup, tgz: string): Promise<number> {
  const vars = ['USERPROFILE', 'HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']
    .map((k) => `set "${k}=${s.env[k]}"`)
    .join('&& ');
  const ps = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${path.join(SCRIPTS, 'deploy-live.ps1')}" -Tgz "${tgz}" -Expect ${NEW} -AgentHome "${s.home}" -Prefix "${s.prefix}" -RunName PocketAgent-rehearsal -NetTask "${s.net}" -NetMinutes 30 -ViaUpdate`;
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
const taskExists = async (name: string) => (await run('schtasks.exe', ['/Query', '/TN', name])).code === 0;
const supervised = async (s: Setup) => (await queryLock(s.home, 'supervisor')).state === 'held';

async function teardown(s: Setup) {
  await run(process.execPath, [s.cli, 'disconnect', '--yes'], s.env).catch(() => undefined);
  // Only this setup's tasks and processes (own task names, own root), nothing else.
  log(describeCleanup(await cleanupIsolation(s.root, [s.task, s.net])));
  await sleep(1_000);
  await rm(s.root, { recursive: true, force: true }).catch(() => undefined);
}

const results: string[] = [];
async function scenario(name: string, fn: (s: Setup) => Promise<string>) {
  log(`▶ ${name}`);
  let s: Setup | null = null;
  try {
    s = await setup();
    const d = await fn(s);
    results.push(`PASS  ${name}\n      ${d}`);
    log(`  ✓ ${d}`);
  } catch (e) {
    results.push(
      `FAIL  ${name}\n      ${(e as Error).message}${s ? `\n      log: ${deployLog(s).split('\n').slice(-8).join(' | ')}` : ''}`,
    );
    log(`  ✗ ${(e as Error).message}`);
  } finally {
    if (s) await teardown(s);
  }
}

try {
  log(describeTiming());
  await scenario(
    'Deploy over the supervised version (its own safe update, from outside any chat)',
    async (s) => {
      const t0 = Date.now();
      await launchDeploy(s, newTgz);
      await waitFor(
        'deploy done',
        () => /safety net removed|safety net kept|previous version online/.test(deployLog(s)),
        900_000,
      );
      check(deployLog(s).includes(`ONLINE with ${NEW}`), `deploy log: ${deployLog(s).slice(-500)}`);
      check(liveVersion() === NEW, `backend sees ${liveVersion()}`);
      check(deployLog(s).includes('supervised: True'), 'the deploy did not see supervision back');
      check(await supervised(s), 'not supervised after the deploy');
      check(await taskExists(s.task), 'supervisor task gone');
      check(!(await taskExists(s.net)), 'safety net left behind');
      return `${s.oldVersion} → ${NEW} online and supervised in ${Math.round((Date.now() - t0) / 1000)} s; safety net removed`;
    },
  );

  await scenario('Broken package: the previous version is put back and stays supervised', async (s) => {
    await launchDeploy(s, brokenTgz);
    await waitFor(
      'deploy done',
      () => /safety net removed|safety net kept|previous version online/.test(deployLog(s)),
      900_000,
    );
    await waitFor(`${s.oldVersion} online`, () => liveVersion() === s.oldVersion, 120_000);
    const v = (await run(process.execPath, [s.cli, '--version'], s.env)).out.trim();
    check(v === s.oldVersion, `installed ${v}`);
    await waitFor('supervised', () => supervised(s), 120_000);
    check(!(await taskExists(s.net)), 'safety net left behind');
    return `rolled back to ${v}, online, supervised: ${deployLog(s).split('\n').filter(Boolean).at(-1)?.slice(33)}`;
  });

  if (process.env['REHEARSE_GUARDIAN'] === '1')
    await scenario(
      'Guardian on after the deploy; a rollback to the older version turns the Guardian off',
      async (s) => {
        await launchDeploy(s, newTgz);
        await waitFor(
          'deploy done',
          () => /safety net removed|safety net kept|previous version online/.test(deployLog(s)),
          900_000,
        );
        check(liveVersion() === NEW, `backend sees ${liveVersion()}`);
        const on = await run(process.execPath, [s.cli, 'guardian', 'on'], s.env);
        check(on.code === 0, `guardian on: ${on.out}`);
        const gTask = guardianTaskName(s.home, defaultAgentHome());
        await waitFor(
          'guardian running',
          async () => (await queryLock(s.home, 'guardian')).state === 'held',
          90_000,
        );
        check(await taskExists(gTask), 'no Guardian task');
        // The new version breaks; the safety net puts the older one back.
        const cliPath = s.cli;
        writeFileSync(cliPath, readFileSync(cliPath, 'utf8').slice(0, 2000));
        const a = await queryLock(s.home, 'agent');
        if (a.state === 'held') await run('taskkill.exe', ['/PID', String(a.info.pid), '/F']);
        const env = {
          ...process.env,
          USERPROFILE: s.env['USERPROFILE'],
          HOME: s.env['HOME'],
          CLAUDE_CONFIG_DIR: s.env['CLAUDE_CONFIG_DIR'],
          CODEX_HOME: s.env['CODEX_HOME'],
        };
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
            'PocketAgent-rehearsal',
          ],
          env,
        );
        await waitFor(`${s.oldVersion} online`, () => liveVersion() === s.oldVersion, 180_000);
        check(!(await taskExists(gTask)), 'the Guardian task is still there');
        check((await queryLock(s.home, 'guardian')).state !== 'held', 'the Guardian still runs');
        const intent = JSON.parse(readFileSync(path.join(s.home, 'intent.json'), 'utf8')) as {
          guardian?: string;
        };
        check(intent.guardian === 'off', `intent ${JSON.stringify(intent)}`);
        await sleep(T.rehearsal.guardianOffStays);
        check(
          !(await taskExists(gTask)) && (await queryLock(s.home, 'guardian')).state !== 'held',
          'the Guardian came back',
        );
        return `${NEW} + Guardian → ${NEW} broken → ${s.oldVersion} put back: Guardian task removed, process stopped, recorded off; still off ${Math.round(T.rehearsal.guardianOffStays / 1000)} s later`;
      },
    );

  await scenario('Deploy killed half-way: the safety net brings the agent back', async (s) => {
    const pid = await launchDeploy(s, newTgz);
    await waitFor(
      'update under way',
      () =>
        deployLog(s).includes('safety net') && existsSync(`${path.dirname(path.dirname(s.cli))}.previous`),
      300_000,
    );
    await run('taskkill.exe', ['/PID', String(pid), '/T', '/F']);
    const npmKill = await run('powershell.exe', [
      '-NoProfile',
      '-Command',
      `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${s.prefix}') -and $_.CommandLine -match 'npm' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.ProcessId }`,
    ]);
    check(await taskExists(s.net), 'safety net not registered');
    await sleep(3_000);
    // What the safety-net task runs (here at once, with the isolated profile).
    const env = {
      ...process.env,
      USERPROFILE: s.env['USERPROFILE'],
      HOME: s.env['HOME'],
      CLAUDE_CONFIG_DIR: s.env['CLAUDE_CONFIG_DIR'],
      CODEX_HOME: s.env['CODEX_HOME'],
    };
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
        'PocketAgent-rehearsal',
      ],
      env,
    );
    const ms = await waitFor('online again', () => liveVersion() !== null, 180_000);
    const v = (await run(process.execPath, [s.cli, '--version'], s.env)).out.trim();
    check(v === s.oldVersion || v === NEW, `installed "${v}"`);
    return `deploy killed mid-update (npm processes ended: ${npmKill.out.trim().split(/\s+/).filter(Boolean).length}); recovery brought ${v} back online in ${Math.round(ms / 1000)} s`;
  });
} finally {
  server.close();
  for (const c of conns) c.ws.terminate();
  console.log(`\n${results.join('\n')}`);
  process.exitCode = results.some((r) => r.startsWith('FAIL')) ? 1 : 0;
  setTimeout(() => process.exit(), 1_000);
}
