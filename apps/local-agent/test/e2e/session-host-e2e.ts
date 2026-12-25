// Real-process test of Phase 4a (Windows): the packaged agent under its supervisor with session
// hosts on, a fake Codex app-server, and the runtime killed outright mid-turn (tree kill, then a
// Job Object). The turn must finish once, never be reported interrupted, never run twice.
// Isolated: own state folder, profile, npm prefix, task, fake backend.
//
//   npx tsx test/e2e/session-host-e2e.ts <package.tgz>
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createEvent } from '@pocket-agent/protocol';
import { WebSocketServer, type WebSocket } from 'ws';
import { queryLock } from '../../src/instance-lock.js';
import { defaultAgentHome } from '../../src/paths.js';
import { ScheduledTask, taskName } from '../../src/scheduled-task.js';
import { createSecretStore } from '../../src/secret-store.js';
import { readHostInfo } from '../../src/session-host/protocol.js';

const [tgz] = process.argv.slice(2);
if (!tgz) throw new Error('usage: session-host-e2e.ts <package.tgz>');
const ROOT = await mkdtemp(path.join(os.tmpdir(), 'pa-hoste2e-'));
const HOME = path.join(ROOT, 'home');
const PROFILE = path.join(ROOT, 'profile');
const PREFIX = path.join(ROOT, 'npm');
const PROJECT = path.join(ROOT, 'project');
const CLI = path.join(PREFIX, 'node_modules', '@mrcodium', 'pocket-agent', 'dist', 'cli.js');
const TASK = taskName(HOME, defaultAgentHome());
if (TASK === 'Pocket Agent') throw new Error('refusing: would use the real task');
const FAKE = path.join(import.meta.dirname, '..', 'fixtures', 'fake-app-server.mjs');
const RELEASE = path.join(ROOT, 'release');
const COUNTS = path.join(ROOT, 'counts.json');
const FAKE_CODEX = path.join(ROOT, 'fake-codex.cmd');
const AGENT_ENV = {
  USERPROFILE: PROFILE,
  HOME: PROFILE,
  CLAUDE_CONFIG_DIR: path.join(PROFILE, '.claude'),
  CODEX_HOME: path.join(PROFILE, '.codex'),
  npm_config_prefix: PREFIX,
  CODEX_PATH: FAKE_CODEX,
  FAKE_RELEASE: RELEASE,
  FAKE_COUNTS: COUNTS,
};
const ENV: NodeJS.ProcessEnv = { ...process.env, POCKET_AGENT_HOME: HOME, ...AGENT_ENV };
for (const k of ['POCKET_AGENT_MANAGED_SESSION', 'POCKET_AGENT_RUNTIME_PID', 'POCKET_AGENT_SHELL_OWNER'])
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
async function waitFor(what: string, cond: () => boolean | Promise<boolean>, ms: number): Promise<number> {
  const t0 = Date.now();
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(250);
  }
  return Date.now() - t0;
}
const agentPid = async () => {
  const s = await queryLock(HOME, 'agent');
  return s.state === 'held' ? s.info.pid : null;
};
/** Turns started across every fake app-server process (each counts in its own file). */
const counts = () => {
  const total = { turnStart: 0, initialize: 0 };
  for (const f of readdirSync(ROOT).filter((n) => n.startsWith('counts.json.'))) {
    const c = JSON.parse(readFileSync(path.join(ROOT, f), 'utf8')) as {
      turnStart: number;
      initialize: number;
    };
    total.turnStart += c.turnStart;
    total.initialize += c.initialize;
  }
  return total;
};

// ── Fake backend ──
const DEVICE = randomUUID();
const SECRET = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '').slice(0, 11);
const frames: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
let live: WebSocket | null = null;
const wss = new WebSocketServer({ noServer: true });
const server = createServer((req, res) =>
  res.writeHead(req.url?.startsWith('/health') ? 200 : 404).end('{}'),
);
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => undefined);
  if (!String(req.headers.authorization).includes(SECRET))
    return void socket.end('HTTP/1.1 401 X\r\ncontent-length: 2\r\n\r\n{}');
  wss.handleUpgrade(req, socket, head, (ws) => {
    live = ws;
    ws.on('message', (d) => {
      const f = JSON.parse(d.toString()) as {
        eventType: string;
        eventId?: string;
        payload: Record<string, unknown>;
      };
      frames.push(f);
      if (f.eventId) ws.send(JSON.stringify(createEvent('ack', { ackEventId: f.eventId })));
    });
    const p = setInterval(() => ws.ping(), 5_000);
    ws.on('close', () => clearInterval(p));
    ws.send(JSON.stringify(createEvent('server.features', { features: [] })));
  });
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const port = (server.address() as { port: number }).port;
const acks = (id: string) =>
  frames
    .filter((f) => f.eventType === 'command.ack' && f.payload['commandId'] === id)
    .map(
      (f) => `${String(f.payload['status'])}${f.payload['error'] ? `:${String(f.payload['error'])}` : ''}`,
    );
const online = () => live !== null && live.readyState === 1;

const results: string[] = [];
async function scenario(name: string, kill: (pid: number) => Promise<void>) {
  log(`▶ ${name}`);
  try {
    await rm(RELEASE, { force: true });
    const before = counts().turnStart;
    const cmd = createEvent('command.execute', {
      commandId: randomUUID(),
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      commandType: 'session.start',
      provider: 'codex',
      projectPath: PROJECT,
      text: `task ${name}`,
    });
    live!.send(JSON.stringify(cmd));
    await waitFor('turn executing', () => acks(cmd.payload.commandId).includes('Executing'), 60_000);
    await waitFor('turn running in the fake app-server', () => counts().turnStart === before + 1, 30_000);
    const host = readHostInfo(HOME, 'codex');
    check(host, 'no session host');
    const pid = (await agentPid())!;
    log(`  killing runtime ${pid} (host ${host.pid} keeps the turn)`);
    const t0 = Date.now();
    await kill(pid);
    await waitFor('runtime gone', async () => (await agentPid()) !== pid, 30_000);
    await writeFile(RELEASE, 'go'); // the turn ends while the runtime is down or restarting
    await waitFor('turn completed', () => acks(cmd.payload.commandId).includes('Completed'), 120_000);
    const a = acks(cmd.payload.commandId);
    check(
      a.filter((x) => x === 'Completed').length === 1,
      `completed ${a.filter((x) => x === 'Completed').length}×: ${a.join(',')}`,
    );
    check(!a.some((x) => x.includes('interrupted')), `reported interrupted: ${a.join(',')}`);
    check(counts().turnStart === before + 1, `turn ran ${counts().turnStart - before}×`);
    check(readHostInfo(HOME, 'codex')?.pid === host.pid, 'the session host changed');
    const d = `turn finished ${Math.round((Date.now() - t0) / 1000)} s after the kill; completed once; same host (PID ${host.pid}); not interrupted, not re-run`;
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
  await mkdir(PROJECT, { recursive: true });
  await writeFile(FAKE_CODEX, `@"${process.execPath}" "${FAKE}" %*\r\n`);
  const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const i = await run(process.execPath, [
    npmCli,
    'install',
    '-g',
    tgz,
    '--prefix',
    PREFIX,
    '--no-fund',
    '--no-audit',
    '--loglevel=error',
  ]);
  check(i.code === 0 && existsSync(CLI), `install failed: ${i.out.slice(-300)}`);
  check(existsSync(path.join(path.dirname(CLI), 'session-host.js')), 'the package has no session-host.js');
  await writeFile(
    path.join(HOME, 'config.json'),
    JSON.stringify({
      apiUrl: `http://127.0.0.1:${port}`,
      deviceId: DEVICE,
      deviceName: 'host-e2e',
      pairedAt: new Date().toISOString(),
    }),
  );
  await createSecretStore(HOME).save(SECRET);
  await writeFile(
    path.join(HOME, 'policy.json'),
    JSON.stringify({ projects: [{ name: 'p', path: PROJECT }], folderAccess: 'allowed' }),
  );
  check((await cli(['autostart', 'enable'])).code === 0, 'autostart enable failed');
  const cfgFile = path.join(HOME, 'supervisor.json');
  const cfg = JSON.parse(await readFile(cfgFile, 'utf8')) as Record<string, unknown>;
  await writeFile(cfgFile, JSON.stringify({ ...cfg, env: AGENT_ENV }, null, 2));
  check((await cli(['session-hosts', 'on'])).code === 0, 'session-hosts on failed');
  await cli(['start', '--background']);
  await waitFor('online', online, 90_000);
  log(`online; task "${TASK}"`);

  await scenario('Runtime tree killed (taskkill /T /F) mid-turn', async (pid) => {
    await run('taskkill.exe', ['/PID', String(pid), '/T', '/F'], process.env);
  });
  await waitFor('online again', async () => online() && !!(await agentPid()), 90_000);
  await scenario('Runtime in a Job Object that is terminated mid-turn', async (pid) => {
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
  });
  await waitFor('online again', async () => online() && !!(await agentPid()), 90_000);
  await scenario('`pocket-agent restart` mid-turn', async () => {
    await cli(['restart']);
  });
} finally {
  log('cleanup');
  await cli(['disconnect', '--yes']).catch(() => undefined);
  await new ScheduledTask(TASK).remove().catch(() => false);
  const left = readHostInfo(HOME, 'codex');
  if (left) await run('taskkill.exe', ['/PID', String(left.pid), '/T', '/F'], process.env);
  const a = await agentPid();
  if (a) await run('taskkill.exe', ['/PID', String(a), '/T', '/F'], process.env);
  for (const c of wss.clients) c.terminate();
  server.close();
  await sleep(1_000);
  await rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
  console.log(`\n${results.join('\n')}`);
  process.exitCode = results.some((r) => r.startsWith('FAIL')) || !results.length ? 1 : 0;
  setTimeout(() => process.exit(), 500);
}
