// Real-process reliability test for Windows (P0). NOT part of `pnpm test`: it registers a real,
// separately named Task Scheduler task and runs the packaged agent from an isolated npm prefix,
// with its own state folder, user profile, fake backend and credentials. It never touches the
// installed Pocket Agent, its task, its Run entry, its state folder or its connection.
//
//   node scripts/pack-npm.mjs && (cd npm && npm pack)
//   npx tsx test/e2e/reliability-e2e.ts <path-to-tgz> [<newer-tgz> <broken-tgz>]
//   E2E_TIMING=fast|real (default fast): the length of the deliberate waits, see timing.ts.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createEvent } from '@pocket-agent/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import { queryLock } from '../../src/instance-lock.js';
import { defaultAgentHome } from '../../src/paths.js';
import { ScheduledTask, taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';
import { cleanupIsolation, describeCleanup } from './cleanup.js';
import { describeTiming, T } from './timing.js';

const [tgz, newerTgz, brokenTgz] = process.argv.slice(2);
if (!tgz || !existsSync(tgz)) throw new Error('usage: reliability-e2e.ts <tgz> [<newer-tgz> <broken-tgz>]');

const REAL_HOME = defaultAgentHome();
const ROOT = await mkdtemp(path.join(os.tmpdir(), 'pa-e2e-'));
const HOME = path.join(ROOT, 'home');
const PROFILE = path.join(ROOT, 'profile');
const PREFIX = path.join(ROOT, 'npm-prefix');
const CLI = path.join(PREFIX, 'node_modules', '@mrcodium', 'pocket-agent', 'dist', 'cli.js');
const TASK = taskName(HOME, REAL_HOME);
if (TASK === 'Pocket Agent' || path.resolve(HOME).toLowerCase() === path.resolve(REAL_HOME).toLowerCase())
  throw new Error('refusing: the test would use the real Pocket Agent task or state folder');

const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  POCKET_AGENT_HOME: HOME,
  USERPROFILE: PROFILE,
  HOME: PROFILE,
  CLAUDE_CONFIG_DIR: path.join(PROFILE, '.claude'),
  CODEX_HOME: path.join(PROFILE, '.codex'),
  npm_config_prefix: PREFIX,
};
for (const k of [
  'POCKET_AGENT_MANAGED_SESSION',
  'POCKET_AGENT_RUNTIME_PID',
  'POCKET_AGENT_SHELL_OWNER',
  'POCKET_AGENT_SUPERVISED',
])
  delete ENV[k];
/** What the supervisor gives the agent (it runs from Task Scheduler with the real environment). */
const AGENT_ENV = {
  USERPROFILE: PROFILE,
  HOME: PROFILE,
  CLAUDE_CONFIG_DIR: ENV['CLAUDE_CONFIG_DIR']!,
  CODEX_HOME: ENV['CODEX_HOME']!,
  npm_config_prefix: PREFIX,
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (m: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${m}`);

function run(
  cmd: string,
  args: string[],
  env = ENV,
  timeoutMs = 300_000,
): Promise<{ code: number; out: string }> {
  return new Promise((resolve) =>
    execFile(
      cmd,
      args,
      { env, windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
      (e, so, se) => resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: `${so}${se}` }),
    ),
  );
}
const cli = (args: string[], extraEnv: NodeJS.ProcessEnv = {}, timeoutMs = 300_000) =>
  run(process.execPath, [CLI, ...args], { ...ENV, ...extraEnv }, timeoutMs);

// ── Fake backend ──────────────────────────────────────────────────────────────────────────────
const DEVICE = randomUUID();
const SECRET = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '').slice(0, 11);
const backend = {
  port: 0,
  server: null as Server | null,
  wss: null as WebSocketServer | null,
  connections: [] as Array<{ at: number; version?: string; ws: WebSocket }>,
  rejectUntil: 0,
  revoked: false,
  upgrades: 0,
  get live() {
    return this.connections.filter((c) => c.ws.readyState === 1);
  },
};
async function startBackend(port = 0): Promise<void> {
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer((req, res) => {
    if (req.url?.startsWith('/health')) return void res.writeHead(200).end('{"status":"ok"}');
    res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => undefined);
    backend.upgrades++;
    const auth = String(req.headers.authorization ?? '');
    const ok = auth.includes(DEVICE) && auth.includes(SECRET);
    const body = backend.revoked ? '{"error":"device_revoked"}' : '{"error":"unauthorized"}';
    if (!ok || backend.revoked || Date.now() < backend.rejectUntil) {
      socket.end(
        `HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\ncontent-length: ${body.length}\r\n\r\n${body}`,
      );
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const conn: { at: number; version?: string; ws: WebSocket } = { at: Date.now(), ws };
      backend.connections.push(conn);
      ws.on('message', (d) => {
        const f = JSON.parse(d.toString()) as {
          eventType: string;
          eventId?: string;
          payload: { agentVersion?: string };
        };
        if (f.eventType === 'device.connected') conn.version = f.payload.agentVersion;
        if (f.eventId) ws.send(JSON.stringify(createEvent('ack', { ackEventId: f.eventId })));
      });
      const ping = setInterval(() => ws.ping(), 5_000);
      ws.on('close', () => clearInterval(ping));
      ws.send(JSON.stringify(createEvent('server.features', { features: [] })));
    });
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  backend.port = (server.address() as { port: number }).port;
  backend.server = server;
  backend.wss = wss;
}
async function stopBackend(): Promise<void> {
  for (const c of backend.connections) c.ws.terminate();
  backend.wss?.close();
  backend.server?.closeAllConnections();
  await new Promise<void>((r) => (backend.server ? backend.server.close(() => r()) : r()));
}

// ── Helpers ───────────────────────────────────────────────────────────────────────────────────
const agent = async () => {
  const s = await queryLock(HOME, 'agent');
  return s.state === 'held' ? s.info : null;
};
const supervisor = async () => {
  const s = await queryLock(HOME, 'supervisor');
  return s.state === 'held' ? s.info : null;
};
async function waitFor<T>(
  what: string,
  check: () => Promise<T | null | false> | T | null | false,
  ms: number,
): Promise<{ value: T; ms: number }> {
  const t0 = Date.now();
  for (;;) {
    const v = await check();
    if (v) return { value: v, ms: Date.now() - t0 };
    if (Date.now() - t0 > ms) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(250);
  }
}
/** A new live connection after `since` (and from a new agent PID when `notPid`). */
const onlineAfter = (since: number, notPid?: number, ms = 90_000) =>
  waitFor(
    'agent online',
    async () => {
      const a = await agent();
      const c = backend.live.find((x) => x.at >= since);
      return a && c && (notPid === undefined || a.pid !== notPid) ? { pid: a.pid, version: c.version } : null;
    },
    ms,
  );
const killTree = (pid: number) => run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], process.env);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const results: Array<{ name: string; ok: boolean; detail: string }> = [];
async function scenario(name: string, fn: () => Promise<string>): Promise<void> {
  log(`▶ ${name}`);
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
    log(`  ✓ ${detail}`);
  } catch (e) {
    results.push({ name, ok: false, detail: (e as Error).message });
    log(`  ✗ ${(e as Error).message}`);
  }
}
function check(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

async function pair(): Promise<void> {
  await mkdir(HOME, { recursive: true });
  await writeFile(
    path.join(HOME, 'config.json'),
    JSON.stringify({
      apiUrl: `http://127.0.0.1:${backend.port}`,
      deviceId: DEVICE,
      deviceName: 'e2e',
      pairedAt: new Date().toISOString(),
    }),
  );
  await createSecretStore(HOME).save(SECRET);
  await writeFile(path.join(HOME, 'policy.json'), JSON.stringify({ projects: [], folderAccess: 'allowed' }));
}

async function cleanup(): Promise<void> {
  log('cleanup');
  await new ScheduledTask(TASK).remove().catch(() => false);
  for (let i = 0; i < 3; i++) {
    const s = await supervisor();
    if (s) await killTree(s.pid);
    const a = await agent();
    if (a) await killTree(a.pid);
    await sleep(500);
  }
  // Only this run's task and processes (by its own task name and its own root), nothing else.
  log(describeCleanup(await cleanupIsolation(ROOT, [TASK])));
  await stopBackend().catch(() => undefined);
  await rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
}

// ── Run ───────────────────────────────────────────────────────────────────────────────────────
process.on('SIGINT', () => void cleanup().then(() => process.exit(130)));
try {
  log(`root ${ROOT}`);
  log(describeTiming());
  log(`task "${TASK}" (the real one, "Pocket Agent", is never touched)`);
  await mkdir(PROFILE, { recursive: true });
  await startBackend();
  log(`fake backend on 127.0.0.1:${backend.port}`);
  log('installing the packaged agent into an isolated npm prefix…');
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const inst = await run(
    process.execPath,
    [npmCli, 'install', '-g', tgz, '--prefix', PREFIX, '--no-fund', '--no-audit', '--loglevel=error'],
    { ...ENV },
    900_000,
  );
  check(inst.code === 0 && existsSync(CLI), `npm install failed: ${inst.out.slice(-500)}`);
  const baseVersion = (await cli(['--version'])).out.trim();
  log(`installed ${baseVersion}`);
  await pair();

  await scenario('Supervision set up without administrator rights (Task Scheduler, per user)', async () => {
    const r = await cli(['autostart', 'enable']);
    check(r.code === 0, `autostart enable failed: ${r.out}`);
    // The agent gets the isolated profile; kept across the agent's own refreshes.
    const cfgFile = path.join(HOME, 'supervisor.json');
    const cfg = JSON.parse(await readFile(cfgFile, 'utf8')) as Record<string, unknown>;
    await writeFile(cfgFile, JSON.stringify({ ...cfg, env: AGENT_ENV }, null, 2));
    const st = await new ScheduledTask(TASK).status();
    check(st.installed, 'task not installed');
    check(st.command?.includes('--home'), `task does not point at the test home: ${st.command}`);
    check(
      !(
        await run(
          'reg.exe',
          ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'PocketAgent'],
          process.env,
        )
      ).out.includes(HOME),
      'test home in the real Run entry',
    );
    return `task "${TASK}" installed: ${st.command}`;
  });

  let pid = 0;
  await scenario('Starts through Task Scheduler and comes online', async () => {
    const t0 = Date.now();
    const r = await cli(['start', '--background']);
    check(r.code === 0, `start --background failed: ${r.out}`);
    const on = await onlineAfter(t0);
    pid = on.value.pid;
    const sup = await supervisor();
    check(sup, 'supervisor not running');
    return `online in ${on.ms} ms (agent PID ${pid}, supervisor PID ${sup.pid})`;
  });

  await scenario('Forced crash of the agent (TerminateProcess) → back online', async () => {
    const t0 = Date.now();
    process.kill(pid, 'SIGKILL');
    const on = await onlineAfter(t0, pid);
    pid = on.value.pid;
    return `back online in ${on.ms} ms (new PID ${pid})`;
  });

  await scenario('Whole agent process tree killed (taskkill /T /F) → back online', async () => {
    const t0 = Date.now();
    await killTree(pid);
    const on = await onlineAfter(t0, pid);
    pid = on.value.pid;
    return `back online in ${on.ms} ms (new PID ${pid})`;
  });

  await scenario('Agent inside a Job Object that is terminated → back online', async () => {
    const t0 = Date.now();
    const r = await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(import.meta.dirname, 'job.ps1'),
        '-Mode',
        'adopt',
        '-TargetPid',
        String(pid),
      ],
      process.env,
    );
    check(r.out.includes('job-terminated'), `job helper: ${r.out}`);
    const on = await onlineAfter(t0, pid);
    pid = on.value.pid;
    return `back online in ${on.ms} ms (new PID ${pid})`;
  });

  await scenario('The 24 Dec incident replayed: "stop; start" from a process the agent started', async () => {
    // A shell the agent itself runs (like a chat's tool shell), running exactly what Codex ran.
    const marker = path.join(ROOT, 'incident.txt');
    const cmd = `"${process.execPath}" "${CLI}" stop > "${marker}" 2>&1 & "${process.execPath}" "${CLI}" start --background >> "${marker}" 2>&1`;
    const r = await cli(['shell', '--detach', '--shell', 'cmd', '--', cmd]);
    check(r.code === 0, `shell failed: ${r.out}`);
    await waitFor(
      'the stop attempt',
      () => existsSync(marker) && readFileSync(marker, 'utf8').includes('Not stopping'),
      60_000,
    );
    await sleep(3_000);
    const a = await agent();
    check(a && a.pid === pid, `the agent was stopped or replaced (now ${a?.pid ?? 'none'})`);
    check(backend.live.length >= 1, 'not online');
    return `stop refused inside the agent's process tree; agent kept running (PID ${pid}): "${readFileSync(marker, 'utf8').split(/\r?\n/)[0]}"`;
  });

  await scenario("Restart from inside the agent (a chat's shell) completes outside it", async () => {
    const t0 = Date.now();
    const r = await cli([
      'shell',
      '--detach',
      '--shell',
      'cmd',
      '--',
      `"${process.execPath}" "${CLI}" restart`,
    ]);
    check(r.code === 0, `shell failed: ${r.out}`);
    const on = await onlineAfter(t0, pid);
    pid = on.value.pid;
    return `restarted and back online in ${on.ms} ms (new PID ${pid})`;
  });

  await scenario('Restart requested by a process whose whole Job Object is then terminated', async () => {
    const desired = path.join(HOME, 'desired-state.json');
    // No earlier restart request in the file, so the job is killed right after this one is written.
    await writeFile(
      desired,
      JSON.stringify({ state: 'running', reason: 'start', at: new Date().toISOString() }),
    );
    const t0 = Date.now();
    const r = await run(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(import.meta.dirname, 'job.ps1'),
        '-Mode',
        'run',
        '-Command',
        process.execPath,
        '-ArgList',
        `"${CLI}" restart`,
        '-WaitFile',
        desired,
        '-WaitText',
        '"restart"',
      ],
      ENV,
    );
    check(r.out.includes('job-terminated'), `job helper: ${r.out}`);
    const on = await onlineAfter(t0, pid);
    pid = on.value.pid;
    return `job killed right after the request; agent restarted, online in ${on.ms} ms (new PID ${pid})`;
  });

  await scenario('Duplicate instances: three concurrent starts while one runs', async () => {
    const before = backend.upgrades;
    const outs = await Promise.all([
      cli(['start'], {}, 60_000),
      cli(['start'], {}, 60_000),
      cli(['start'], {}, 60_000),
    ]);
    check(
      outs.every((o) => o.out.includes('already running')),
      `not all refused: ${outs.map((o) => o.out.trim()).join(' | ')}`,
    );
    await sleep(3_000);
    check((await agent())?.pid === pid, 'agent changed');
    check(backend.upgrades === before, `extra connections: ${backend.upgrades - before}`);
    return 'all three refused by the lock; one agent, no extra connection, no REPLACED';
  });

  await scenario('Stale PID: agent.pid points at an unrelated live process', async () => {
    const stray = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await sleep(500);
    await writeFile(path.join(HOME, 'agent.pid'), String(stray.pid));
    // status/stop must name the real agent, never the stray process.
    const st = JSON.parse((await cli(['status', '--json'])).out) as { running: boolean };
    check(st.running, 'status says not running');
    const r = await cli(['stop']);
    check(r.code === 0, `stop failed: ${r.out}`);
    await sleep(1_000);
    check(alive(stray.pid!), 'the unrelated process was killed');
    check(!(await agent()), 'agent still running after stop');
    // With the agent stopped and a live stray PID in the file, a start still starts.
    await writeFile(path.join(HOME, 'agent.pid'), String(stray.pid));
    const t0 = Date.now();
    const s = await cli(['start', '--background']);
    check(!s.out.includes('already running'), `start refused: ${s.out}`);
    const on = await onlineAfter(t0);
    pid = on.value.pid;
    check(alive(stray.pid!), 'the unrelated process was killed');
    stray.kill();
    return `stray PID ${stray.pid} untouched; stop/start used the real agent (now PID ${pid}, online in ${on.ms} ms)`;
  });

  await scenario(
    'Intentional stop is respected by the supervisor (and after a supervisor restart)',
    async () => {
      const r = await cli(['stop']);
      check(r.code === 0 && r.out.includes('stays stopped'), `stop: ${r.out}`);
      await sleep(T.reliability.stoppedStays);
      check(!(await agent()), 'agent was started again');
      const sup = await supervisor();
      check(sup, 'supervisor not running');
      await killTree(sup.pid);
      await waitFor('supervisor back', supervisor, 90_000);
      await sleep(T.reliability.stoppedAfterSupervisorRestart);
      check(!(await agent()), 'agent started by the new supervisor');
      const t0 = Date.now();
      await cli(['start', '--background']);
      const on = await onlineAfter(t0);
      pid = on.value.pid;
      return `stayed stopped for ${T.reliability.stoppedStays / 1000} s and across a supervisor restart; start brought it back in ${on.ms} ms`;
    },
  );

  await scenario('Supervisor killed → Task Scheduler starts it again; the agent keeps running', async () => {
    const sup = await supervisor();
    check(sup, 'no supervisor');
    const t0 = Date.now();
    // The supervisor process alone (a crash): what it started keeps running.
    process.kill(sup.pid, 'SIGKILL');
    const back = await waitFor(
      'supervisor back',
      async () => {
        const s = await supervisor();
        return s && s.pid !== sup.pid ? s : null;
      },
      120_000,
    );
    check((await agent())?.pid === pid, 'agent was restarted or lost');
    return `supervisor back in ${back.ms} ms (${Date.now() - t0} ms); agent PID ${pid} untouched`;
  });

  await scenario('Supervisor and agent killed together → both back', async () => {
    const sup = await supervisor();
    check(sup, 'no supervisor');
    const t0 = Date.now();
    await killTree(sup.pid);
    await killTree(pid);
    const on = await onlineAfter(t0, pid, 150_000);
    pid = on.value.pid;
    return `online again in ${on.ms} ms (new PID ${pid})`;
  });

  await scenario('Temporary authentication failures: retried, never exits', async () => {
    backend.rejectUntil = Date.now() + T.reliability.authRejectFor;
    for (const c of backend.live) c.ws.terminate();
    const t0 = Date.now();
    await sleep(T.reliability.authRejectObserve);
    check((await agent())?.pid === pid, 'the agent exited during the rejections');
    const on = await onlineAfter(t0, undefined, 180_000);
    check(on.value.pid === pid, 'agent was replaced');
    const logTail = readFileSync(path.join(HOME, 'agent.log'), 'utf8')
      .split('\n')
      .filter((l) => l.includes('rejected'));
    check(logTail.length > 0, 'no rejection logged');
    return `same agent (PID ${pid}) reconnected ${Math.round((Date.now() - t0) / 1000)} s after the rejections began; ${logTail.length} rejection(s) logged`;
  });

  await scenario(`Backend restart (server down ${T.reliability.backendDown / 1000} s) → reconnects`, async () => {
    const port = backend.port;
    await stopBackend();
    await sleep(T.reliability.backendDown);
    const t0 = Date.now();
    backend.connections = [];
    await startBackend(port);
    const on = await onlineAfter(t0, undefined, 90_000);
    return `reconnected ${on.ms} ms after the server came back (same PID: ${on.value.pid === pid})`;
  });

  if (newerTgz && brokenTgz) {
    await scenario('Update refused from inside a Pocket Agent chat', async () => {
      const r = await cli(['update', '--package', newerTgz], { POCKET_AGENT_MANAGED_SESSION: '1' });
      check(r.code === 2 && r.out.includes('Not updating'), `update: ${r.out}`);
      check((await agent())?.pid === pid, 'agent touched');
      return 'refused; agent untouched';
    });

    await scenario('Update to a newer version: comes online with it', async () => {
      const t0 = Date.now();
      const r = await cli(['update', '--package', newerTgz], {}, 600_000);
      check(r.code === 0, `update failed: ${r.out}`);
      const on = await onlineAfter(t0, pid, 30_000);
      pid = on.value.pid;
      check(on.value.version && on.value.version !== baseVersion, `still ${on.value.version}`);
      return `${baseVersion} → ${on.value.version} in ${Math.round((Date.now() - t0) / 1000)} s: ${r.out.trim().split('\n').at(-1)}`;
    });

    await scenario('Broken update: the previous version is put back and comes online', async () => {
      const before = (await cli(['--version'])).out.trim();
      const t0 = Date.now();
      const r = await cli(['update', '--package', brokenTgz], {}, 600_000);
      check(r.code !== 0, 'broken update reported success');
      const v = (await cli(['--version'])).out.trim();
      check(v === before, `installed version is now "${v}" (was ${before})`);
      const on = await onlineAfter(t0, undefined, 120_000);
      pid = on.value.pid;
      check(on.value.version === before, `online with ${on.value.version}`);
      return `rolled back to ${before}, online: ${r.out.trim().split('\n').at(-1)}`;
    });
  }

  await scenario('Revocation is final: agent exits, nothing restarts it', async () => {
    backend.revoked = true;
    for (const c of backend.live) c.ws.terminate();
    await waitFor('agent exit', async () => !(await agent()), 120_000);
    await sleep(T.reliability.revokedStays);
    check(!(await agent()), 'agent was started again after revocation');
    const desired = JSON.parse(await readFile(path.join(HOME, 'desired-state.json'), 'utf8')) as {
      state: string;
      reason: string;
    };
    check(desired.state === 'stopped' && desired.reason === 'revoked', `desired: ${JSON.stringify(desired)}`);
    check(!existsSync(path.join(HOME, 'credentials.dpapi')), 'credentials kept');
    return 'exited, credentials removed, desired state "stopped (revoked)", not restarted';
  });

  await scenario('Disconnect removes the task and stops the supervisor', async () => {
    backend.revoked = false;
    const r = await cli(['disconnect', '--yes']);
    check(r.code === 0, `disconnect failed: ${r.out}`);
    check(!(await new ScheduledTask(TASK).status()).installed, 'task still installed');
    await sleep(2_000);
    check(!(await supervisor()), 'supervisor still running');
    check(!(await agent()), 'agent still running');
    return 'task removed; supervisor and agent stopped';
  });
} finally {
  await cleanup();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} scenarios passed`);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}\n      ${r.detail}`);
  process.exitCode = failed.length ? 1 : 0;
}
