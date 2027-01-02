// Rehearses scripts/deploy-live.ps1 -ViaUpdate (+ recover-live.ps1) on an isolated copy of this PC
// as it is now: the supervised 3.16.0 (the exact package it runs), this PC's npm shims, a fake
// backend. Never touches the live install, its task, Run entry or state folder.
//
// An old package before 3.16.0 (e.g. 3.15.9, npm `latest` until 3.18.2) has no supervisor and no
// `update --package`: its start at sign-in is a Run entry, and deploy-live.ps1 moves it without
// -ViaUpdate (install aside, npm install, `autostart enable`, Run entry removed). Its own
// `autostart enable` / `disconnect` always use the live Run value name ("PocketAgent"), so this
// suite never runs them: it writes the Run entry 3.15.x writes, under this setup's own name (the
// one 3.16+ uses for a non-default state folder, `autostartValueName`).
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
import { autostartCommand, autostartCommandRegistered, autostartValueName, AUTOSTART_VALUE } from '../../src/autostart.js';
import { queryLock } from '../../src/instance-lock.js';
import { readIntent } from '../../src/intent.js';
import { defaultAgentHome } from '../../src/paths.js';
import { taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';
import { guardianHealthFile, guardianTaskName } from '../../src/guardian/paths.js';
import { guardianKeptOnRollback } from './rollback-rule.js';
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
  /** The old package predates supervision (< 3.16.0): Run entry, deploy without -ViaUpdate. */
  preSupervisor: boolean;
  /** This setup's Run value (never the live "PocketAgent"). */
  runName: string;
}

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const olderThan = (v: string, major: number, minor: number) => {
  const [a = 0, b = 0] = v.split('-')[0]!.split('.').map(Number);
  return a < major || (a === major && b < minor);
};
const runEntry = (name: string) => autostartCommandRegistered(undefined, name);
/** Pocket Agent's own installed version (`--version`), read without starting anything. */
const installedVersion = async (s: Setup) => (await run(process.execPath, [s.cli, '--version'], s.env)).out.trim();
/** What a PC on this version would have chosen: Guardian and remote actions never on by themselves. */
async function guardianStaysOff(s: Setup): Promise<string> {
  const gTask = guardianTaskName(s.home, defaultAgentHome());
  check(!(await taskExists(gTask)), 'a Guardian task was installed by the upgrade');
  check((await queryLock(s.home, 'guardian')).state !== 'held', 'a Guardian runs after the upgrade');
  const i = readIntent(s.home);
  check(i.guardian !== 'on', `intent.guardian is ${i.guardian}`);
  check(i.guardianActions !== 'on', `intent.guardianActions is ${i.guardianActions}`);
  return `Guardian off (no task, not running, intent.guardian=${i.guardian ?? 'unset'}, guardianActions=${i.guardianActions ?? 'unset'})`;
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
  const oldVersion = (await run(process.execPath, [cli, '--version'], env)).out.trim();
  const preSupervisor = olderThan(oldVersion, 3, 16);
  const runName = autostartValueName(home, defaultAgentHome());
  check(runName !== AUTOSTART_VALUE, 'would use the live Run value');
  const cfgFile = path.join(home, 'supervisor.json');
  if (preSupervisor) {
    // What `autostart enable` on 3.15.x leaves: a Run entry (here under this setup's own name).
    // The supervisor that replaces it must give the agent the isolated profile: 3.16+'s
    // `autostart enable` keeps the env of an existing supervisor.json (3.15.x never reads it).
    await writeFile(cfgFile, JSON.stringify({ version: '0', nodePath: process.execPath, cliPath: cli, env: isolated }));
    const add = await run('reg.exe', [
      'add', RUN_KEY, '/v', runName, '/t', 'REG_SZ', '/d', autostartCommand(process.execPath, cli), '/f',
    ]);
    check(add.code === 0, `Run entry: ${add.out}`);
  } else {
    check(
      (await run(process.execPath, [cli, 'autostart', 'enable'], env)).code === 0,
      'autostart enable failed',
    );
    const cfg = JSON.parse(await readFile(cfgFile, 'utf8')) as Record<string, unknown>;
    await writeFile(cfgFile, JSON.stringify({ ...cfg, env: isolated }, null, 2));
  }
  await run(process.execPath, [cli, 'start', '--background'], env);
  await waitFor(`${oldVersion} online`, () => liveVersion() === oldVersion, 90_000);
  return { root, home, prefix, cli, env, task, net, oldVersion, preSupervisor, runName };
}

/** deploy-live.ps1 -ViaUpdate, created by WMI (outside this process tree), with the isolated profile. */
async function launchDeploy(s: Setup, tgz: string): Promise<number> {
  const vars = ['USERPROFILE', 'HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']
    .map((k) => `set "${k}=${s.env[k]}"`)
    .join('&& ');
  const ps = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${path.join(SCRIPTS, 'deploy-live.ps1')}" -Tgz "${tgz}" -Expect ${NEW} -AgentHome "${s.home}" -Prefix "${s.prefix}" -RunName ${s.runName} -NetTask "${s.net}" -NetMinutes 30${s.preSupervisor ? '' : ' -ViaUpdate'}`;
  // Evidence: the deploy's own console (PowerShell errors included) and its exit code, next to
  // deploy.log (kept with a failed scenario's evidence).
  const con = path.join(s.home, 'deploy.console.txt');
  const cmdline = `cmd.exe /v:on /c "${vars}&& ${ps} > "${con}" 2>&1 & echo exit=!ERRORLEVEL! at !TIME! >> "${con}""`;
  const r = await run('powershell.exe', [
    '-NoProfile',
    '-Command',
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdline.replace(/'/g, "''")}' }; "$($r.ReturnValue) $($r.ProcessId)"`,
  ]);
  const [rv, pid] = r.out.trim().split(/\s+/);
  check(rv === '0', `WMI create failed: ${r.out}`);
  return Number(pid);
}
/**
 * deploy.log as it is now. Windows refuses opens for a moment after a file is written (EBUSY, seen
 * with any writer, also with full sharing): such a read is retried, it is not the log's content.
 */
function deployLog(s: Setup): string {
  return readRetried(path.join(s.home, 'deploy.log'));
}
function readRetried(file: string): string {
  for (let i = 1; ; i++) {
    try {
      return existsSync(file) ? readFileSync(file, 'utf8') : '';
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if ((code !== 'EBUSY' && code !== 'EPERM') || i >= 40) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** deploy-result.json: written last by deploy-live.ps1 (temp file + rename), or null before that. */
type DeployResult = {
  deployId: string;
  outcome: 'deployed' | 'aborted' | 'restored' | 'not-recovered' | 'deployed-unsupervised';
  exitCode: number;
  detail: string;
  expect: string;
  installed: string;
  online: boolean;
  supervised: boolean;
  supervisedByCurrentCode: boolean;
  safetyNet: 'kept' | 'removed';
};
function deployResult(s: Setup): DeployResult | null {
  const text = readRetried(path.join(s.home, 'deploy-result.json'));
  return text ? (JSON.parse(text.replace(/^\uFEFF/, '')) as DeployResult) : null;
}
/** The deploy process's exit code, once it has ended (its console's last line), else null. */
function deployExit(s: Setup): number | null {
  const m = /exit=(-?\d+) at /.exec(readRetried(path.join(s.home, 'deploy.console.txt')));
  return m ? Number(m[1]) : null;
}
/** Until the deploy process has ended; then its marker, which must be there and agree with its exit code. */
async function deployDone(s: Setup): Promise<DeployResult> {
  await waitFor('deploy done (its process ended)', () => deployExit(s) !== null, 900_000);
  const r = deployResult(s);
  const code = deployExit(s);
  check(!!r, `the deploy ended (exit ${code}) without deploy-result.json; log:\n${deployLog(s).slice(-3000)}`);
  check(r!.exitCode === code, `deploy-result.json says exit ${r!.exitCode}, the process exited ${code}`);
  check(r!.expect === NEW, `deploy-result.json is for ${r!.expect}`);
  return r!;
}
function expectDeployed(s: Setup, r: DeployResult): void {
  check(
    r.outcome === 'deployed' && r.exitCode === 0,
    `deploy outcome ${r.outcome} (exit ${r.exitCode}): ${r.detail}; log:\n${deployLog(s).slice(-6000)}`,
  );
  check(r.installed === NEW && r.online, `deploy-result.json: installed ${r.installed}, online ${r.online}`);
  check(r.supervised && r.supervisedByCurrentCode, 'deploy-result.json: not supervised by the current supervisor code');
  check(r.safetyNet === 'removed', 'deploy-result.json: safety net kept');
}

const taskExists = async (name: string) => (await run('schtasks.exe', ['/Query', '/TN', name])).code === 0;
const supervised = async (s: Setup) => (await queryLock(s.home, 'supervisor')).state === 'held';

async function teardown(s: Setup) {
  // 3.15.x's disconnect removes the live Run value ("PocketAgent"): never run it.
  const v = await installedVersion(s).catch(() => '');
  if (v && !olderThan(v, 3, 16))
    await run(process.execPath, [s.cli, 'disconnect', '--yes'], s.env).catch(() => undefined);
  if (s.runName !== AUTOSTART_VALUE) await run('reg.exe', ['delete', RUN_KEY, '/v', s.runName, '/f']);
  // Only this setup's tasks and processes (own task names, own root), nothing else.
  log(describeCleanup(await cleanupIsolation(s.root, [s.task, s.net])));
  await sleep(1_000);
  await rm(s.root, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * A failed scenario's evidence, copied before the teardown removes its folder: the test home's
 * logs and state files, and what `status --json` says (with a time limit: it is what the deploy
 * script's Online check runs). Into the e2e logs folder, which CI uploads.
 */
async function keepEvidence(s: Setup, name: string): Promise<void> {
  const dest = path.join(os.tmpdir(), 'pa-e2e-logs', `rehearsal-evidence-${name.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 40)}`);
  await mkdir(dest, { recursive: true }).catch(() => undefined);
  for (const f of ['agent.log', 'supervisor.log', 'deploy.log', 'deploy.console.txt', 'desired-state.json', 'supervisor.json', 'intent.json', 'config.json'])
    await copyFile(path.join(s.home, f), path.join(dest, f)).catch(() => undefined);
  const st = await new Promise<string>((resolve) =>
    execFile(process.execPath, [s.cli, 'status', '--json'], { env: s.env, timeout: 60_000, windowsHide: true }, (e, out, err) =>
      resolve(`exit ${e ? ((e as { code?: unknown }).code ?? 'timeout/killed') : 0}\n${out}\n${err}`),
    ),
  );
  await writeFile(path.join(dest, 'status.txt'), st).catch(() => undefined);
  log(`  evidence kept in ${dest}`);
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
    if (s) await keepEvidence(s, name);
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
      expectDeployed(s, await deployDone(s));
      check(deployLog(s).includes(`ONLINE with ${NEW}`), `deploy log (this run):\n${deployLog(s).slice(-6000)}`);
      check(liveVersion() === NEW, `backend sees ${liveVersion()}`);
      if (s.preSupervisor) {
        // No -ViaUpdate: the deploy set up the task itself; the supervisor starts within a minute.
        await waitFor('supervised', () => supervised(s), 150_000);
        check(!(await runEntry(s.runName)), `the ${s.oldVersion} Run entry is still there`);
      } else check(deployLog(s).includes('supervised: True'), 'the deploy did not see supervision back');
      check(await supervised(s), 'not supervised after the deploy');
      check(await taskExists(s.task), 'supervisor task gone');
      check(!(await taskExists(s.net)), 'safety net left behind');
      const g = await guardianStaysOff(s);
      return `${s.oldVersion} → ${NEW} online and supervised in ${Math.round((Date.now() - t0) / 1000)} s; safety net removed${s.preSupervisor ? '; Run entry replaced by the task' : ''}; ${g}`;
    },
  );

  await scenario('Broken package: the previous version is put back and stays supervised', async (s) => {
    await launchDeploy(s, brokenTgz);
    {
      const r = await deployDone(s);
      check(
        r.outcome === 'restored' && r.exitCode === 2,
        `deploy outcome ${r.outcome} (exit ${r.exitCode}): ${r.detail}; log:\n${deployLog(s).slice(-6000)}`,
      );
      check(r.installed === s.oldVersion && r.online, `deploy-result.json: installed ${r.installed}, online ${r.online}`);
      check(r.safetyNet === 'removed', 'deploy-result.json: safety net kept');
    }
    await waitFor(`${s.oldVersion} online`, () => liveVersion() === s.oldVersion, 120_000);
    const v = (await run(process.execPath, [s.cli, '--version'], s.env)).out.trim();
    check(v === s.oldVersion, `installed ${v}`);
    if (s.preSupervisor) {
      // Put back as it was: its Run entry, no supervisor task (3.15.x has no supervisor).
      check(!!(await runEntry(s.runName)), 'Run entry not restored');
      check(!(await taskExists(s.task)), 'supervisor task left installed for a version without one');
    } else await waitFor('supervised', () => supervised(s), 120_000);
    check(!(await taskExists(s.net)), 'safety net left behind');
    return `rolled back to ${v}, online, ${s.preSupervisor ? 'Run entry back, no task' : 'supervised'}: ${deployLog(s).split('\n').filter(Boolean).at(-1)?.slice(33)}`;
  });

  if (process.env['REHEARSE_GUARDIAN'] === '1')
    await scenario(
      'Guardian on after the deploy; a rollback keeps it to a version that runs it (3.17+), turns it off for an older one',
      async (s) => {
        await launchDeploy(s, newTgz);
        expectDeployed(s, await deployDone(s));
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
            s.runName,
          ],
          env,
        );
        await waitFor(`${s.oldVersion} online`, () => liveVersion() === s.oldVersion, 180_000);
        // deploy-live.ps1 / recover-live.ps1 (DisableGuardianIfOld) turn the Guardian off only when the
        // version put back predates the Guardian's runtime (3.17): guardianKeptOnRollback, checked
        // against the scripts' own PowerShell by test/rollback-rule.test.ts. Put back to 3.17 or later
        // (e.g. production's 3.18.2, rehearsed on 1 Jan 2027), the Guardian must stay on, running and
        // guarding the version that was put back; put back to an older one (3.15.9), turned off.
        if (guardianKeptOnRollback(s.oldVersion)) {
          check(await taskExists(gTask), 'the Guardian task was removed');
          check((await queryLock(s.home, 'guardian')).state === 'held', 'the Guardian no longer runs');
          const kept = JSON.parse(readFileSync(path.join(s.home, 'intent.json'), 'utf8')) as { guardian?: string };
          check(kept.guardian === 'on', `intent ${JSON.stringify(kept)}`);
          await waitFor(
            `the Guardian guarding ${s.oldVersion}`,
            () => {
              try {
                const h = JSON.parse(readFileSync(guardianHealthFile(s.home), 'utf8')) as {
                  condition?: string;
                  installed?: { version?: string | null };
                };
                return h.condition === 'ok' && h.installed?.version === s.oldVersion;
              } catch {
                return false;
              }
            },
            300_000,
          );
          await sleep(T.rehearsal.guardianOffStays);
          check(
            (await taskExists(gTask)) && (await queryLock(s.home, 'guardian')).state === 'held',
            'the Guardian stopped after the rollback',
          );
          return `${NEW} + Guardian → ${NEW} broken → ${s.oldVersion} put back: the Guardian stays on (task kept, running, intent on), reports ${s.oldVersion} installed with condition ok, still running ${Math.round(T.rehearsal.guardianOffStays / 1000)} s later`;
        }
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
    check(deployResult(s) === null, 'a deploy killed half-way left deploy-result.json');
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
        s.runName,
      ],
      env,
    );
    const ms = await waitFor('online again', () => liveVersion() !== null, 180_000);
    const v = (await run(process.execPath, [s.cli, '--version'], s.env)).out.trim();
    check(v === s.oldVersion || v === NEW, `installed "${v}"`);
    if (s.preSupervisor)
      check(
        !!(await runEntry(s.runName)) || (await taskExists(s.task)),
        'neither the Run entry nor the supervisor task is left: nothing starts it at sign-in',
      );
    return `deploy killed mid-update (npm processes ended: ${npmKill.out.trim().split(/\s+/).filter(Boolean).length}); recovery brought ${v} back online in ${Math.round(ms / 1000)} s`;
  });
} finally {
  server.close();
  for (const c of conns) c.ws.terminate();
  console.log(`\n${results.join('\n')}`);
  process.exitCode = results.some((r) => r.startsWith('FAIL')) ? 1 : 0;
  setTimeout(() => process.exit(), 1_000);
}
